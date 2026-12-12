// The agent's payment: `walletSpendParts` (the M-of-N floor = the agent key,
// our rule invoked as withdraw-0) plus the Mandate Settings reference input
// the rule reads. Also: building a transaction WITHOUT local evaluation so the
// node itself judges it, and reading a rejection back as text.

import { type Asset, type PartEntry, referenceInput, type UTxO } from "@meshsdk/core";
import { walletSpendParts } from "@contracts-library/meshjs";
import { type MandateWallet, nextPeriodState, periodStateOf, withPeriodState } from "./wallet.js";

/**
 * Validity window of an agent payment, from the latest block. The rule needs a
 * finite upper bound (I7), and the ledger only accepts one it can translate to
 * a slot: about 3k/f slots past the tip, i.e. 300 s on the local Yaci devnet
 * (k = 100, f = 1, 1 s slots) and 36 h on preprod. Two minutes fits both.
 */
export const PAYMENT_TTL_MS = 2 * 60 * 1000;

const lovelaceOfAmount = (amount: Asset[]) => BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

/** `amount` with `lovelace` taken off its lovelace entry. */
export function subtractLovelace(amount: Asset[], lovelace: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: a.unit, quantity: (BigInt(a.quantity) - lovelace).toString() }
      : { ...a },
  );
}

export type PaymentInput = {
  wallet: MandateWallet;
  walletUtxo: UTxO;
  walletConfigUtxo: UTxO;
  /** The Mandate Settings UTxO, referenced (null = omit it). */
  mandateSettingsUtxo: UTxO | null;
  agentKeyHash: string;
  payTo: string;
  lovelace: bigint;
  /** POSIX ms; at or before the current chain time. */
  validFrom: number;
  /** POSIX ms; finite and not after the mandate's `expires_at`. */
  validUntil: number;
};

/**
 * The agent's payment parts. The agent pays the fee and collateral from its
 * own key-address UTxOs (the rule credits only those to the agent, I4); the
 * wallet's continuation keeps everything but the payment.
 */
export function agentPaymentParts(o: PaymentInput & { changeAmount?: Asset[] }): PartEntry[] {
  // A stacked wallet (Mandate + the stock period limit) also advances the
  // period limit's state, and keeps the whole validity range inside one period.
  const current = periodStateOf(o.wallet, o.walletUtxo);
  // The period limit charges the wallet's NET lovelace outflow: the payment,
  // unless a caller-chosen `changeAmount` keeps less (or more) in the wallet.
  const kept = o.changeAmount?.find((a) => a.unit === "lovelace")?.quantity;
  const outflow = kept === undefined ? o.lovelace : lovelaceOfAmount(o.walletUtxo.output.amount) - BigInt(kept);
  const next = current && nextPeriodState(o.wallet, current, outflow, o.validFrom);
  const validUntil = next ? Math.min(o.validUntil, next.period) : o.validUntil;
  return [
    walletSpendParts({
      script: o.wallet.script,
      walletUtxo: o.walletUtxo,
      settingsUtxo: o.walletConfigUtxo,
      datum: withPeriodState(o.wallet, next),
      payoutAddress: o.payTo,
      payoutAmount: [{ unit: "lovelace", quantity: o.lovelace.toString() }],
      changeAmount: o.changeAmount ?? subtractLovelace(o.walletUtxo.output.amount, o.lovelace),
      signers: [o.agentKeyHash],
      spenderScripts: o.wallet.period ? [o.wallet.rule, o.wallet.period.script] : [o.wallet.rule],
      validFrom: o.validFrom,
      validUntil,
    }),
    o.mandateSettingsUtxo ? referenceInput({ utxo: o.mandateSettingsUtxo }) : false,
  ];
}

/** One failed script of a rejected build: its redeemer and the part it belongs to. */
export type FailedScript = { tag: string; index: number; part?: string; label?: string; message: string };

/** A rejected build or submit: the error text, the scripts' traces and which scripts failed. */
export type Rejection = {
  message: string;
  scriptLogs: string[];
  failed: FailedScript[];
  causes: string[];
};

/** Collect the error message, failed scripts and their logs (traces) from an error chain. */
export function explainRejection(err: unknown): Rejection {
  const logs: string[] = [];
  const failed: FailedScript[] = [];
  const causes: string[] = [];
  const seen = new Set<unknown>();
  const visit = (e: unknown) => {
    if (e === null || typeof e !== "object" || seen.has(e)) return;
    seen.add(e);
    if (e !== err && e instanceof Error) causes.push(e.message);
    const o = e as { failures?: (FailedScript & { logs?: string[] })[]; details?: unknown; cause?: unknown };
    for (const f of o.failures ?? []) {
      logs.push(...(f.logs ?? []));
      if (!failed.some((x) => x.tag === f.tag && x.index === f.index)) {
        failed.push({ tag: f.tag, index: f.index, part: f.part, label: f.label, message: f.message });
      }
    }
    visit(o.details);
    visit(o.cause);
  };
  visit(err);
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return { message, scriptLogs: [...new Set(logs)], failed, causes };
}

/** What the node said when it refused a transaction (it does not echo traces). */
export type LedgerVerdict = {
  /** The phase-2 marker: the transaction claimed its scripts pass, they did not. */
  phase2: boolean;
  /** Script credentials the ledger names as failing, e.g. `RewardingScript (ScriptCredential <hash>)`. */
  failingScripts: string[];
  raw: string;
};

/** Parse a node refusal into the failing scripts it names. */
export function ledgerVerdict(r: Rejection): LedgerVerdict {
  const raw = JSON.stringify(r).replace(/\\+"/g, '"');
  const failingScripts = [
    // One level of nested parentheses inside the credential is allowed.
    ...new Set(raw.match(/(Rewarding|Spending|Minting|Certifying)Script \((?:[^()]|\([^()]*\))*\)/g) ?? []),
  ];
  return { phase2: /ValidationTagMismatch \(IsValid True\)/.test(raw), failingScripts, raw };
}

/** One script the node's evaluator (Ogmios) reports as failing, with its traces. */
export type NodeScriptFailure = { purpose: string; index: number; traces: string[]; error: string };

type OgmiosFailure = {
  validator?: { index?: number; purpose?: string };
  error?: { data?: { validationError?: string; traces?: string[] } };
};

/** Ogmios v5 (jsonwsp) `EvaluationResult`: `{ "<purpose>:<index>": { memory, steps } }`, at least one entry. */
export function isLegacyEvaluationPass(result: { EvaluationResult?: unknown; EvaluationFailure?: unknown }): boolean {
  const r = result.EvaluationResult;
  if (result.EvaluationFailure !== undefined || r === null || typeof r !== "object" || Array.isArray(r)) return false;
  const budgets = Object.values(r as Record<string, unknown>);
  return (
    budgets.length > 0 &&
    budgets.every((b) => {
      const { memory, steps } = (b ?? {}) as { memory?: unknown; steps?: unknown };
      return typeof memory === "number" && typeof steps === "number";
    })
  );
}

/**
 * Evaluate a transaction with the node-side evaluator behind the provider
 * (Yaci Store forwards to Ogmios `EvaluateTx`). Unlike a local evaluator that
 * stops at the first failure, Ogmios reports EVERY failing script with its
 * traces. Returns [] when every script passes.
 */
export async function nodeEvaluation(
  provider: { evaluateTx(tx: string): Promise<unknown> },
  tx: string,
): Promise<NodeScriptFailure[]> {
  try {
    await provider.evaluateTx(tx);
    return [];
  } catch (err) {
    // Mesh's Blockfrost-style providers throw the HTTP error as a JSON string.
    let body: unknown = err;
    if (typeof err === "string") {
      try {
        body = JSON.parse(err);
      } catch {
        throw err;
      }
    }
    // Yaci's Ogmios bridge answers a PASSING evaluation in the legacy
    // jsonwsp shape (`result.EvaluationResult`), which Mesh throws as
    // JSON-encoded text (sometimes encoded twice).
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        throw err;
      }
    }
    const legacy = (body as { result?: { EvaluationResult?: unknown; EvaluationFailure?: unknown } })?.result;
    if (legacy && "EvaluationResult" in legacy) {
      // A pass only if it has the shape of one: no failure alongside, and every
      // entry an execution budget. Anything else is not read as "no script fails".
      if (isLegacyEvaluationPass(legacy)) return [];
      throw err;
    }
    const message = (body as { data?: { message?: string } })?.data?.message;
    if (typeof message !== "string") throw err;
    let parsed: { result?: { EvaluationFailure?: { data?: OgmiosFailure[] } } };
    try {
      parsed = JSON.parse(message);
    } catch {
      throw err;
    }
    const failures = parsed.result?.EvaluationFailure?.data;
    if (!Array.isArray(failures)) throw err;
    return failures.map((f) => ({
      purpose: f.validator?.purpose ?? "?",
      index: f.validator?.index ?? -1,
      traces: f.error?.data?.traces ?? [],
      error: (f.error?.data?.validationError ?? "").split("\n")[0] ?? "",
    }));
  }
}
