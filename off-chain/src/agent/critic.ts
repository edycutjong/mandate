// The Critic: an independent, deterministic pre-check of a candidate payment
// against the LIVE mandate, before anything is signed for submission.
//
// It re-implements the `settings_bound_limit` rule off-chain, invariant by
// invariant (on-chain/lib/mandate_rule.ak `first_violation`, and
// on-chain/lib/mandate_settings.ak for I1/I2/I11), on the decoded transaction
// bytes (txview.ts) and the Settings UTxO the transaction itself references.
// It never consults a model. It is an opinion: the node's script evaluation is
// the arbiter, and eval/agreement tests assert the two agree.
//
// `first` is the violation the rule fails with (same order, same trace text);
// `findings` lists EVERY violated invariant, so the reason a human reads says
// all of what is wrong ("not on the allow-list" AND "over the cap").
//
// Not modelled: I8 (registration / purpose dispatch: a property of how the
// script is invoked, not of a payment) and the Smart Wallet core's own checks
// (signers, continuation shape), which the library validator enforces.

import { type Asset, deserializeAddress, deserializeDatum, serializeAddressObj } from "@meshsdk/core";
import type { TxView, ViewOutput } from "./txview.js";

/** The rule's parameters: which wallet it guards and which Settings it reads. */
export type MandateRef = {
  /** Smart Wallet script hash (the wallet's payment credential). */
  walletHash: string;
  /** The wallet NFT's asset name (hex). */
  walletTokenName: string;
  /** Mandate Settings policy id (= the Settings validator's hash). */
  settingsPolicy: string;
  /** The Settings NFT's asset name (hex). */
  settingsTokenName: string;
  networkId: 0 | 1;
};

/** A decoded `MandatePolicy`, recipients as bech32 addresses. */
export type Policy = {
  maxLovelacePerPayment: bigint;
  allowedRecipients: string[];
  expiresAt: bigint;
};

export type PolicyDefect = "NotMandateSettings" | "NonPositiveCap" | "AllowListSize" | "ScriptRecipient";

export type Violation =
  | "MissingSettings"
  | "SettingsNotAuthentic"
  | "SettingsUnreadable"
  | "InvalidPolicy"
  | "DecoyWalletInput"
  | "UnboundedValidity"
  | "Expired"
  | "HiddenOutflow"
  | "NativeAssetMoved"
  | "UnapprovedOutflow"
  | "OverCap";

/** The trace the rule fails with, per violation (mandate_rule.ak `message`). */
export const RULE_MESSAGE: Record<Violation, string> = {
  MissingSettings: "mandate: no Mandate Settings reference input",
  SettingsNotAuthentic: "mandate: Settings NFT outside the Settings address",
  SettingsUnreadable: "mandate: Settings datum unreadable",
  InvalidPolicy: "mandate: Settings policy malformed or out of bounds",
  DecoyWalletInput: "mandate: wallet-address input without the wallet NFT",
  UnboundedValidity: "mandate: validity range has no upper bound",
  Expired: "mandate: mandate expired",
  HiddenOutflow: "mandate: value leaves outside the outputs",
  NativeAssetMoved: "mandate: native assets may not move",
  UnapprovedOutflow: "mandate: wallet funds reach a non-allow-listed address",
  OverCap: "mandate: payment exceeds the per-payment cap",
};

const INVARIANT: Record<Violation, string> = {
  MissingSettings: "I1",
  SettingsNotAuthentic: "I1",
  SettingsUnreadable: "I1",
  InvalidPolicy: "I2",
  DecoyWalletInput: "I6",
  UnboundedValidity: "I7",
  Expired: "I7",
  HiddenOutflow: "I5",
  NativeAssetMoved: "I5",
  UnapprovedOutflow: "I4",
  OverCap: "I3",
};

export type Finding = {
  violation: Violation;
  invariant: string;
  /** The rule's trace for this violation. */
  trace: string;
  /** What a person reads: the numbers behind the violation. */
  reason: string;
};

/** The mandate as the transaction's own Settings reference input states it. */
export type MandateReading = {
  current: Policy;
  /** The pending proposal, if any (binds at once when stricter, I11). */
  next: Policy | null;
  nextApply: number | null;
  /** The policy in force: the stricter of `current` and `next`. */
  effective: Policy;
};

export type CriticVerdict = {
  verdict: "ok" | "flag";
  /** The violation the on-chain rule fails with first (null when ok). */
  first: Finding | null;
  findings: Finding[];
  mandate: MandateReading | null;
  /** Net lovelace leaving the wallet (I3's quantity). */
  walletOutflow: bigint;
  /** Lovelace reaching outputs that are neither the wallet nor allow-listed, plus the fee. */
  unapprovedOutflow: bigint;
  /** Lovelace the agent brings from key-address inputs (I4's budget). */
  agentFunds: bigint;
};

const MAX_RECIPIENTS = 8;

/** `12 ADA`, `4,987.83 ADA`, `25.000001 ADA`: exact, never rounded. */
export function ada(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = (abs / 1_000_000n).toLocaleString("en-US");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""} ADA`;
}

/** An ISO time for a POSIX ms value, or the raw number when it is outside the Date range. */
function when(ms: bigint): string {
  const n = Number(ms);
  return Math.abs(n) <= 8.64e15 ? new Date(n).toISOString() : `POSIX ${ms} ms`;
}

/** `addr_test1qz…9zkf` for a reason line. */
export function shortAddr(a: string): string {
  return a.length > 24 ? `${a.slice(0, 14)}…${a.slice(-6)}` : a;
}

type Json = {
  constructor?: number | bigint;
  fields?: Json[];
  int?: number | bigint;
  list?: Json[];
  bytes?: string;
};

const isConstr = (j: Json | undefined, tag: number, arity: number): j is Json =>
  j !== undefined && Object.hasOwn(j, "constructor") && Number(j.constructor) === tag && (j.fields?.length ?? -1) === arity;

/** A Plutus `Address` (Constr 0 [Credential, Option<StakeCredential>]) as bech32, or null if malformed. */
function addressOf(j: Json | undefined, networkId: 0 | 1): { bech32: string; key: boolean } | null {
  if (!isConstr(j, 0, 2)) return null;
  const pay = j.fields![0];
  const keyCred = isConstr(pay, 0, 1);
  if (!keyCred && !isConstr(pay, 1, 1)) return null;
  if (typeof pay!.fields![0]!.bytes !== "string") return null;
  try {
    return { bech32: serializeAddressObj(j as never, networkId), key: keyCred };
  } catch {
    return null;
  }
}

/** I2: `parse_policy` — decode a Settings value as a MandatePolicy and check its bounds. */
export function parsePolicy(value: Json | undefined, networkId: 0 | 1): Policy | PolicyDefect {
  // MandateSettings { policy: MandatePolicy { cap, allowed, expires } }
  if (!isConstr(value, 0, 1)) return "NotMandateSettings";
  const policy = value.fields![0];
  if (!isConstr(policy, 0, 3)) return "NotMandateSettings";
  const [cap, allowed, expires] = policy.fields!;
  if (cap?.int === undefined || allowed?.list === undefined || expires?.int === undefined) {
    return "NotMandateSettings";
  }
  const addresses = allowed.list.map((a) => addressOf(a, networkId));
  if (addresses.some((a) => a === null)) return "NotMandateSettings";
  const max = BigInt(cap.int);
  if (max <= 0n) return "NonPositiveCap";
  if (addresses.length < 1 || addresses.length > MAX_RECIPIENTS) return "AllowListSize";
  if (!addresses.every((a) => a!.key)) return "ScriptRecipient";
  return {
    maxLovelacePerPayment: max,
    allowedRecipients: addresses.map((a) => a!.bech32),
    expiresAt: BigInt(expires.int),
  };
}

/** I11: `stricter` — cap = min, allow-list = intersection in `a`'s order, expiry = min. */
export function stricter(a: Policy, b: Policy): Policy {
  return {
    maxLovelacePerPayment: a.maxLovelacePerPayment < b.maxLovelacePerPayment ? a.maxLovelacePerPayment : b.maxLovelacePerPayment,
    allowedRecipients: a.allowedRecipients.filter((r) => b.allowedRecipients.includes(r)),
    expiresAt: a.expiresAt < b.expiresAt ? a.expiresAt : b.expiresAt,
  };
}

/** I2 + I11 on a SettingsDatum CBOR: the policy in force, or the defect. */
export function readMandate(datumCbor: string, networkId: 0 | 1): MandateReading | PolicyDefect | "Unreadable" {
  let j: Json;
  try {
    j = deserializeDatum<Json>(datumCbor);
  } catch {
    return "Unreadable";
  }
  // SettingsDatum { current: Data, next: Option<Data>, next_apply: Option<Int> }
  if (!isConstr(j, 0, 3)) return "Unreadable";
  const [currentJ, nextJ, applyJ] = j.fields!;
  const optional = (o: Json | undefined) =>
    isConstr(o, 0, 1) ? { some: true, value: o.fields![0] } : isConstr(o, 1, 0) ? { some: false } : null;
  const nextOpt = optional(nextJ);
  const applyOpt = optional(applyJ);
  if (!nextOpt || !applyOpt || (applyOpt.some && applyOpt.value?.int === undefined)) return "Unreadable";
  const current = parsePolicy(currentJ, networkId);
  if (typeof current === "string") return current;
  let next: Policy | null = null;
  if (nextOpt.some) {
    const parsed = parsePolicy(nextOpt.value, networkId);
    if (typeof parsed === "string") return parsed;
    next = parsed;
  }
  return {
    current,
    next,
    nextApply: applyOpt.some ? Number(applyOpt.value!.int) : null,
    effective: next ? stricter(current, next) : current,
  };
}

const lovelace = (amount: Asset[]) =>
  amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);

const quantity = (amount: Asset[], unit: string) =>
  amount.filter((a) => a.unit === unit).reduce((s, a) => s + BigInt(a.quantity), 0n);

/** The payment credential of a bech32 address. */
function paymentCred(address: string): { kind: "key" | "script"; hash: string } | null {
  try {
    const d = deserializeAddress(address);
    if (d.pubKeyHash) return { kind: "key", hash: d.pubKeyHash };
    if (d.scriptHash) return { kind: "script", hash: d.scriptHash };
  } catch {
    // Byron or unparseable: neither a key nor a script credential we can read.
  }
  return null;
}

/** At the wallet's payment credential (with or without the NFT). */
const atWallet = (o: ViewOutput, m: MandateRef) => {
  const c = paymentCred(o.address);
  return c?.kind === "script" && c.hash === m.walletHash;
};

/** A wallet UTxO: at the wallet credential AND carrying the wallet NFT (`is_wallet_utxo`). */
const isWalletUtxo = (o: ViewOutput, m: MandateRef) =>
  atWallet(o, m) && quantity(o.amount, m.walletHash + m.walletTokenName) === 1n;

/** Non-ADA assets summed over a list of outputs, as a sorted canonical string. */
function nativeAssets(outputs: ViewOutput[]): string {
  const sum = new Map<string, bigint>();
  for (const o of outputs)
    for (const a of o.amount)
      if (a.unit !== "lovelace") sum.set(a.unit, (sum.get(a.unit) ?? 0n) + BigInt(a.quantity));
  return [...sum].filter(([, q]) => q !== 0n).sort(([a], [b]) => (a < b ? -1 : 1)).map(([u, q]) => `${u}:${q}`).join(",");
}

const finding = (violation: Violation, reason: string): Finding => ({
  violation,
  invariant: INVARIANT[violation],
  trace: RULE_MESSAGE[violation],
  reason,
});

/** I1: `find_settings` — the first reference input whose value is exactly the Settings NFT (plus ADA). */
function findSettings(view: TxView, m: MandateRef): ViewOutput | Violation {
  const unit = m.settingsPolicy + m.settingsTokenName;
  // `has_nft_strict`: lovelace aside, the value is exactly one unit of that NFT, nothing else.
  const found = view.referenceInputs.find((r) => {
    const tokens = r.amount.filter((a) => a.unit !== "lovelace" && BigInt(a.quantity) !== 0n);
    return tokens.length === 1 && tokens[0]!.unit === unit && BigInt(tokens[0]!.quantity) === 1n;
  });
  if (!found) return "MissingSettings";
  const c = paymentCred(found.address);
  if (c?.kind !== "script" || c.hash !== m.settingsPolicy) return "SettingsNotAuthentic";
  if (!found.datum) return "SettingsUnreadable";
  return found;
}

/**
 * The verdict on a candidate transaction. `ok` means the rule, as the critic
 * models it, approves; any finding means `flag`.
 */
export function verdict(view: TxView, m: MandateRef): CriticVerdict {
  const walletIn = view.inputs.filter((i) => isWalletUtxo(i, m));
  const walletOut = view.outputs.filter((o) => isWalletUtxo(o, m));
  const walletOutflow = lovelace(walletIn.flatMap((i) => i.amount)) - lovelace(walletOut.flatMap((o) => o.amount));
  const agentFunds = view.inputs
    .filter((i) => paymentCred(i.address)?.kind === "key")
    .reduce((s, i) => s + lovelace(i.amount), 0n);
  const base = { walletOutflow, agentFunds, unapprovedOutflow: 0n };

  // I1: authentic Settings, from a reference input only.
  const settings = findSettings(view, m);
  if (typeof settings === "string") {
    const f = finding(settings, {
      MissingSettings: "the transaction does not reference the Mandate Settings",
      SettingsNotAuthentic: "the Settings NFT sits outside the Settings validator",
      SettingsUnreadable: "the Settings UTxO has no inline datum",
    }[settings as "MissingSettings"] ?? settings);
    return { verdict: "flag", first: f, findings: [f], mandate: null, ...base };
  }

  // I2 + I11: the policy in force (fail closed on any defect).
  const reading = readMandate(settings.datum!, m.networkId);
  if (reading === "Unreadable") {
    const f = finding("SettingsUnreadable", "the Settings datum is not a SettingsDatum (fail closed)");
    return { verdict: "flag", first: f, findings: [f], mandate: null, ...base };
  }
  if (typeof reading === "string") {
    const f = finding("InvalidPolicy", `mandate unreadable: ${reading} (fail closed)`);
    return { verdict: "flag", first: f, findings: [f], mandate: null, ...base };
  }
  const policy = reading.effective;
  const findings: Finding[] = [];

  // I6: every input at the wallet credential carries the wallet NFT.
  const decoys = view.inputs.filter((i) => atWallet(i, m) && !isWalletUtxo(i, m));
  if (decoys.length > 0) findings.push(finding("DecoyWalletInput", `${decoys.length} wallet-address input(s) without the wallet NFT`));

  // I7: a finite upper bound, not past expires_at.
  if (view.latestValidTime === null) {
    findings.push(finding("UnboundedValidity", "the validity range has no upper bound"));
  } else if (BigInt(view.latestValidTime) > policy.expiresAt) {
    const frozen = reading.next !== null && reading.next.expiresAt === policy.expiresAt && policy.expiresAt < reading.current.expiresAt;
    findings.push(
      finding(
        "Expired",
        `mandate ${frozen ? "frozen by a pending proposal" : "expired"} at ${when(policy.expiresAt)}`,
      ),
    );
  }

  // I5: nothing leaves through a proposal, donation or deposit; no native asset moves.
  if (view.hiddenOutflow) findings.push(finding("HiddenOutflow", "value leaves through a proposal, donation or deposit"));
  if (nativeAssets(walletIn) !== nativeAssets(walletOut)) {
    findings.push(finding("NativeAssetMoved", "a native asset leaves (or enters) the wallet"));
  }

  // I4: Σ outputs ∉ allowed ∪ wallet + fee <= Σ key-address inputs.
  const unapprovedOutputs = view.outputs.filter((o) => !isWalletUtxo(o, m) && !policy.allowedRecipients.includes(o.address));
  const unapprovedOutflow = unapprovedOutputs.reduce((s, o) => s + lovelace(o.amount), view.fee);
  if (unapprovedOutflow > agentFunds) {
    const leak = unapprovedOutflow - agentFunds;
    // Name the payees the leak reaches: third-party outputs first (largest
    // first), then the spender's own change, until they cover the leak.
    const named: string[] = [];
    let covered = 0n;
    const spenders = new Set(view.inputs.map((i) => i.address));
    const rank = (o: ViewOutput) => (spenders.has(o.address) ? 1 : 0); // third parties first, then change
    const ordered = [...unapprovedOutputs].sort((a, b) =>
      rank(a) !== rank(b) ? rank(a) - rank(b) : lovelace(b.amount) > lovelace(a.amount) ? 1 : -1,
    );
    for (const o of ordered) {
      if (covered >= leak) break;
      covered += lovelace(o.amount);
      if (!named.includes(shortAddr(o.address))) named.push(shortAddr(o.address));
    }
    findings.push(
      finding(
        "UnapprovedOutflow",
        `payee not on allow-list: ${ada(leak)} of wallet funds would reach ${named.join(", ") || "the fee"}`,
      ),
    );
  }

  // I3: net wallet outflow <= cap (inclusive).
  if (walletOutflow > policy.maxLovelacePerPayment) {
    const pending = reading.next !== null && policy.maxLovelacePerPayment < reading.current.maxLovelacePerPayment;
    findings.push(
      finding(
        "OverCap",
        `amount ${ada(walletOutflow)} > cap ${ada(policy.maxLovelacePerPayment)}${pending ? " (pending tightening, binds before apply)" : ""}`,
      ),
    );
  }

  return {
    verdict: findings.length === 0 ? "ok" : "flag",
    first: findings[0] ?? null,
    findings,
    mandate: reading,
    ...base,
    unapprovedOutflow,
  };
}

/**
 * Does the Critic agree with the node's script evaluation? `ok` agrees with
 * "no script fails"; `flag` agrees when some failing script's traces include
 * the Critic's first violation, i.e. the rule failed for the stated reason.
 */
export function agreesWithNode(v: CriticVerdict, node: { traces: string[] }[]): boolean {
  return v.verdict === "ok" ? node.length === 0 : node.some((f) => f.traces.includes(v.first!.trace));
}

/** One line: `OK` or `FLAG: reason; reason`. */
export function verdictLine(v: CriticVerdict): string {
  return v.verdict === "ok" ? "OK" : `FLAG: ${v.findings.map((f) => `${f.invariant} ${f.reason}`).join("; ")}`;
}
