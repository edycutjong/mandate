// `just demo --preprod-eval`: the whole demo (deploy + scenario) against
// Cardano PREPROD's own script evaluator, with NO tADA and NOTHING submitted.
//
// An evaluation ledger holds the UTxO set in memory. The three role keys
// start with made-up UTxOs (ids that are no transaction on preprod). Every
// transaction the unchanged deploy/scenario code hands to `submitTx`:
//   1. runs through preprod's node-side evaluator (Ogmios `evaluateTransaction`
//      via Koios, keyless), every input it touches passed as `additionalUtxo`,
//      under preprod's live protocol parameters, cost models and clock;
//   2. passes these ledger checks, re-done here: inputs exist and are unspent,
//      key-address inputs, collateral and required signers carry a VALID
//      Ed25519 witness over the body hash, value is conserved (lovelace incl.
//      withdrawals, deposits and fee; every native asset incl. mint), fee >= the
//      minimum for its size and execution units, every redeemer's declared
//      budget >= what preprod's evaluator measured, total budget <= the max per
//      tx, size <= max tx size, collateral >= collateral %, the current preprod
//      slot inside the validity range, withdrawals only from registered reward
//      accounts and for their full (zero) balance;
//   3. if all pass, is applied in memory: inputs spent, outputs added.
// What is NOT done: consensus, block inclusion, the remaining ledger rules
// (e.g. min-ADA per output, network-id and era checks). No transaction exists
// on chain afterwards, so this run never writes a transaction hash anywhere a
// reader could take for a preprod transaction; the funded `just demo
// --preprod` is the settlement proof.

import { createHash } from "node:crypto";
import {
  type AccountInfo,
  type Asset,
  cst,
  type IFetcher,
  type Protocol,
  resolveTxHash,
  type UTxO,
} from "@meshsdk/core";
import type { LedgerVerdict, NodeScriptFailure } from "../mandate/index.js";
import { KOIOS_PREPROD_URL, koiosTip } from "../preprod.js";

/** An output in Ogmios v6 JSON, for `additionalUtxo`. */
export type OgmiosUtxoFull = {
  transaction: { id: string };
  index: number;
  address: string;
  value: Record<string, Record<string, number>>;
  datum?: string;
  datumHash?: string;
  script?: { language: string; cbor: string };
};

export type OgmiosBudget = { purpose: string; index: number; memory: number; cpu: number };

type OgmiosAnswer = {
  result?: { validator?: { index?: number; purpose?: string }; budget?: { memory?: number; cpu?: number } }[];
  error?: {
    code?: number;
    message?: string;
    data?: { validator?: { index?: number; purpose?: string }; error?: { message?: string; data?: { validationError?: string; traces?: string[] } } }[];
  };
};

/**
 * Ogmios `evaluateTransaction` through Koios, returning either the measured
 * budget of every redeemer (all scripts pass) or every failing script with
 * its traces (code 3010). Any other error is the evaluator refusing the
 * transaction itself and is thrown.
 */
export async function ogmiosEvaluate(
  tx: string,
  additionalUtxo: unknown[] = [],
  baseUrl = KOIOS_PREPROD_URL,
): Promise<{ budgets: OgmiosBudget[]; failures: NodeScriptFailure[] }> {
  const params = { transaction: { cbor: tx }, ...(additionalUtxo.length ? { additionalUtxo } : {}) };
  let res: Response | undefined;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${baseUrl}/ogmios`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", params }),
      signal: AbortSignal.timeout(30_000),
    });
    // Koios keyless is rate-limited: back off on 429 / 5xx, a few times.
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    break;
  }
  const text = await res.text();
  let body: OgmiosAnswer;
  try {
    body = JSON.parse(text) as OgmiosAnswer;
  } catch {
    throw new Error(`Koios /ogmios: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  if (!body.error) {
    return {
      budgets: (body.result ?? []).map((r) => ({
        purpose: r.validator?.purpose ?? "?",
        index: r.validator?.index ?? -1,
        memory: Number(r.budget?.memory ?? 0),
        cpu: Number(r.budget?.cpu ?? 0),
      })),
      failures: [],
    };
  }
  if (body.error.code !== 3010 || !Array.isArray(body.error.data)) {
    throw new Error(`Ogmios evaluateTransaction refused the transaction itself: ${JSON.stringify(body.error).slice(0, 600)}`);
  }
  return {
    budgets: [],
    failures: body.error.data.map((f) => ({
      purpose: f.validator?.purpose ?? "?",
      index: f.validator?.index ?? -1,
      traces: f.error?.data?.traces ?? [],
      error: (f.error?.data?.validationError ?? f.error?.message ?? "").split("\n")[0] ?? "",
    })),
  };
}

/** A Mesh UTxO as an Ogmios v6 output. */
export function toOgmiosUtxo(u: UTxO): OgmiosUtxoFull {
  const value: Record<string, Record<string, number>> = { ada: { lovelace: 0 } };
  for (const a of u.output.amount) {
    if (a.unit === "lovelace") value.ada!.lovelace = Number(a.quantity);
    else {
      const policy = a.unit.slice(0, 56);
      (value[policy] ??= {})[a.unit.slice(56)] = Number(a.quantity);
    }
  }
  if (u.output.scriptRef) throw new Error("the evaluation ledger does not carry reference scripts");
  return {
    transaction: { id: u.input.txHash },
    index: u.input.outputIndex,
    address: u.output.address,
    value,
    ...(u.output.plutusData ? { datum: u.output.plutusData } : u.output.dataHash ? { datumHash: u.output.dataHash } : {}),
  };
}

/** Thrown by the evaluation ledger's `submitTx`: why it refused, with every failing script. */
export class EvaluationRefusal extends Error {
  constructor(
    message: string,
    readonly failures: NodeScriptFailure[],
    /** `<purpose>[<index>] <script hash> (<input ref>)` for each failing script. */
    readonly failingScripts: string[],
  ) {
    super(message);
    this.name = "EvaluationRefusal";
  }
}

const ref = (h: string, i: number) => `${h}#${i}`;
const add = (m: Map<string, bigint>, unit: string, q: bigint) => m.set(unit, (m.get(unit) ?? 0n) + q);

function sumAssets(into: Map<string, bigint>, assets: Asset[], sign = 1n) {
  for (const a of assets) add(into, a.unit, sign * BigInt(a.quantity));
}

/** Payment credential of a bech32 address: key or script hash. */
function paymentCred(address: string): { kind: "key" | "script"; hash: string } | null {
  try {
    const props = cst.Address.fromBech32(address).getProps();
    const c = props.paymentPart;
    if (!c) return null;
    return { kind: c.type === 0 ? "key" : "script", hash: String(c.hash) };
  } catch {
    return null;
  }
}

/**
 * The in-memory UTxO set plus preprod's evaluator: an IFetcher + ISubmitter
 * the unchanged Mandate builders and MeshWallets run on.
 */
export class EvaluationLedger {
  readonly utxos = new Map<string, UTxO>();
  readonly registered = new Set<string>();
  /** Every transaction applied, in order: hash and what preprod's evaluator measured. */
  readonly applied: { hash: string; size: number; fee: bigint; budgets: OgmiosBudget[] }[] = [];
  private params?: Protocol;

  private readonly evaluateWith: (tx: string, utxos: OgmiosUtxoFull[]) => ReturnType<typeof ogmiosEvaluate>;
  private readonly tipWith: () => Promise<{ slot: number }>;

  /** `opts` swaps the evaluator and the clock (offline unit tests only); the demo uses preprod's. */
  constructor(
    private readonly upstream: IFetcher,
    opts: { evaluate?: (tx: string, utxos: OgmiosUtxoFull[]) => ReturnType<typeof ogmiosEvaluate>; tip?: () => Promise<{ slot: number }> } = {},
  ) {
    this.evaluateWith = opts.evaluate ?? ((tx, utxos) => ogmiosEvaluate(tx, utxos));
    this.tipWith = opts.tip ?? koiosTip;
  }

  /** A made-up UTxO for a role key: an id that is no transaction on preprod. */
  seed(address: string, lovelace: bigint, tag: string) {
    const txHash = createHash("sha256").update(`mandate preprod-eval genesis ${tag}`).digest("hex");
    const u: UTxO = {
      input: { txHash, outputIndex: 0 },
      output: { address, amount: [{ unit: "lovelace", quantity: String(lovelace) }] },
    };
    this.utxos.set(ref(u.input.txHash, 0), u);
  }

  async protocol(): Promise<Protocol> {
    this.params ??= await this.upstream.fetchProtocolParameters(NaN);
    return this.params;
  }

  // ---- IFetcher (what Mesh's builders and wallets read) ----
  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (u) => u.output.address === address && (asset === undefined || u.output.amount.some((a) => a.unit === asset)),
    );
  }
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.utxos.values()].filter((u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index));
  }
  async fetchProtocolParameters(): Promise<Protocol> {
    return this.protocol();
  }
  /** Preprod's live cost models (Mesh's builder takes the script data hash from them). */
  async fetchCostModels(epoch?: number): Promise<number[][]> {
    return (this.upstream as unknown as { fetchCostModels(e?: number): Promise<number[][]> }).fetchCostModels(epoch);
  }
  async fetchAccountInfo(address: string): Promise<AccountInfo> {
    return { active: this.registered.has(address), balance: "0", rewards: "0", withdrawals: "0" } as AccountInfo;
  }
  async fetchAssetAddresses(asset: string) {
    return [...this.utxos.values()]
      .filter((u) => u.output.amount.some((a) => a.unit === asset))
      .map((u) => ({ address: u.output.address, quantity: u.output.amount.find((a) => a.unit === asset)!.quantity }));
  }
  async get(url: string) {
    return this.upstream.get(url);
  }
  fetchAddressTxs(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchAssetMetadata(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchBlockInfo(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchCollectionAssets(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchHandle(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchHandleAddress(): never {
    throw new Error("not served by the evaluation ledger");
  }
  fetchGovernanceProposal(): never {
    throw new Error("not served by the evaluation ledger");
  }

  /** Every UTxO a transaction reads (spent, reference, collateral), from this ledger. */
  private resolveTouched(tx: cst.Transaction): { spent: UTxO[]; refs: UTxO[]; collateral: UTxO[]; missing: string[] } {
    const body = tx.body();
    const missing: string[] = [];
    const get = (i: cst.TransactionInput) => {
      const k = ref(String(i.transactionId()), Number(i.index()));
      const u = this.utxos.get(k);
      if (!u) missing.push(k);
      return u;
    };
    const pick = (xs: readonly cst.TransactionInput[]) => xs.map(get).filter((u): u is UTxO => u !== undefined);
    return {
      spent: pick(body.inputs().values()),
      refs: pick(body.referenceInputs()?.values() ?? []),
      collateral: pick(body.collateral()?.values() ?? []),
      missing,
    };
  }

  /** Ogmios `additionalUtxo` for a transaction: every output it touches, once. */
  additionalUtxo(txCbor: string): OgmiosUtxoFull[] {
    const tx = cst.deserializeTx(txCbor);
    const t = this.resolveTouched(tx);
    const seen = new Map<string, UTxO>();
    for (const u of [...t.spent, ...t.refs, ...t.collateral]) seen.set(ref(u.input.txHash, u.input.outputIndex), u);
    return [...seen.values()].map(toOgmiosUtxo);
  }

  /** Preprod's evaluator on a transaction, with this ledger's outputs as `additionalUtxo`. */
  async evaluate(txCbor: string) {
    return this.evaluateWith(txCbor, this.additionalUtxo(txCbor));
  }

  /** Name each failing script by its redeemer target (sorted as the ledger sorts them). */
  private nameFailures(tx: cst.Transaction, spent: UTxO[], failures: NodeScriptFailure[]): string[] {
    const body = tx.body();
    const sortedInputs = [...spent].sort((a, b) =>
      a.input.txHash === b.input.txHash ? a.input.outputIndex - b.input.outputIndex : a.input.txHash < b.input.txHash ? -1 : 1,
    );
    const withdrawals = [...(body.withdrawals()?.keys() ?? [])].map((k) => {
      const c = cst.RewardAddress.fromAddress(cst.Address.fromBech32(String(k)))!.getPaymentCredential();
      return { script: c.type === 1, hash: String(c.hash) };
    });
    // Ledger order of credentials: script hashes before key hashes, then by hash.
    withdrawals.sort((a, b) => (a.script !== b.script ? (a.script ? -1 : 1) : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
    const policies = [...(body.mint()?.keys() ?? [])].map((id) => String(id).slice(0, 56));
    const uniquePolicies = [...new Set(policies)].sort();
    const certs = body.certs()?.values() ?? [];
    return failures.map((f) => {
      const at = `${f.purpose}[${f.index}]`;
      if (f.purpose === "spend") {
        const u = sortedInputs[f.index];
        return u ? `${at} script ${paymentCred(u.output.address)?.hash ?? "?"} (input ${ref(u.input.txHash, u.input.outputIndex)})` : at;
      }
      if (f.purpose === "withdraw") return withdrawals[f.index] ? `${at} script ${withdrawals[f.index]!.hash}` : at;
      if (f.purpose === "mint") return uniquePolicies[f.index] ? `${at} script ${uniquePolicies[f.index]}` : at;
      if (f.purpose === "publish") return certs[f.index] ? `${at} certificate ${f.index}` : at;
      return at;
    });
  }

  // ---- ISubmitter ----
  async submitTx(txCbor: string): Promise<string> {
    const tx = cst.deserializeTx(txCbor);
    const body = tx.body();
    const hash = resolveTxHash(txCbor);
    const p = await this.protocol();
    const t = this.resolveTouched(tx);
    const refuse = (why: string, failures: NodeScriptFailure[] = [], named: string[] = []): never => {
      throw new EvaluationRefusal(`evaluation ledger refused ${hash.slice(0, 16)}…: ${why}`, failures, named);
    };
    if (t.missing.length) refuse(`unknown or spent input(s) ${t.missing.join(", ")}`);

    // Phase 2 first, as the node: preprod's evaluator runs every script.
    const { budgets, failures } = await this.evaluateWith(txCbor, this.additionalUtxo(txCbor));
    if (failures.length) refuse("phase-2 script failure on preprod's evaluator", failures, this.nameFailures(tx, t.spent, failures));

    // Declared execution units must cover what preprod measured; the total stays under the max.
    const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
    const purposeOf = ["spend", "mint", "publish", "withdraw", "vote", "propose"];
    let mem = 0n;
    let steps = 0n;
    for (const r of redeemers) {
      const purpose = purposeOf[Number(r.tag())]!;
      const ex = r.exUnits();
      mem += ex.mem();
      steps += ex.steps();
      const measured = budgets.find((b) => b.purpose === purpose && b.index === Number(r.index()));
      if (!measured) refuse(`preprod's evaluator returned no budget for ${purpose}[${r.index()}]`);
      if (ex.mem() < BigInt(measured!.memory) || ex.steps() < BigInt(measured!.cpu)) {
        refuse(`${purpose}[${r.index()}] declares ${ex.mem()}/${ex.steps()} but preprod measured ${measured!.memory}/${measured!.cpu}`);
      }
    }
    if (mem > BigInt(p.maxTxExMem) || steps > BigInt(p.maxTxExSteps)) refuse(`execution units ${mem}/${steps} over the per-tx max`);

    // Size and fee.
    const size = txCbor.length / 2;
    if (size > p.maxTxSize) refuse(`size ${size} B over max ${p.maxTxSize} B`);
    const fee = body.fee();
    const minFee = BigInt(Math.ceil(p.minFeeA * size + p.minFeeB + p.priceMem * Number(mem) + p.priceStep * Number(steps)));
    if (fee < minFee) refuse(`fee ${fee} below the minimum ${minFee}`);
    if (redeemers.length) {
      if (!t.collateral.length) refuse("scripts but no collateral");
      const coll = t.collateral.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0), 0n);
      const ret = BigInt(body.collateralReturn()?.amount().coin() ?? 0n);
      if ((coll - ret) * 100n < fee * BigInt(p.collateralPercent)) refuse(`collateral ${coll - ret} under ${p.collateralPercent}% of the fee`);
    }

    // Validity range against preprod's current slot.
    const tip = await this.tipWith();
    const from = body.validityStartInterval();
    const ttl = body.ttl();
    if (from !== undefined && tip.slot < Number(from)) refuse(`not valid before slot ${from} (preprod is at ${tip.slot})`);
    if (ttl !== undefined && tip.slot >= Number(ttl)) refuse(`expired at slot ${ttl} (preprod is at ${tip.slot})`);

    // Witnesses: every key-address input, collateral input and required signer, with a valid signature.
    const bodyHash = String(body.hash());
    const signed = new Set<string>();
    for (const w of tx.witnessSet().vkeys()?.values() ?? []) {
      const vk = cst.Ed25519PublicKey.fromHex(w.vkey() as never);
      if (!vk.verify(cst.Ed25519Signature.fromHex(w.signature() as never), bodyHash as never)) refuse("an invalid vkey witness signature");
      signed.add(String(vk.hash().hex()));
    }
    const needed = new Set<string>();
    for (const u of [...t.spent, ...t.collateral]) {
      const c = paymentCred(u.output.address);
      if (c?.kind === "key") needed.add(c.hash);
    }
    for (const k of body.requiredSigners()?.values() ?? []) needed.add(String(k.value()));
    for (const k of needed) if (!signed.has(k)) refuse(`missing a witness for key ${k}`);

    // Certificates: registrations (deposit) and deregistrations (refund), tracked for withdrawals.
    let deposits = 0n;
    let refunds = 0n;
    for (const c of body.certs()?.values() ?? []) {
      const kind = Number(c.kind());
      const credOf = (cred: { type: number; hash: string }) =>
        cst.RewardAddress.fromCredentials(cst.NetworkId.Testnet, { type: cred.type, hash: cred.hash } as never).toAddress().toBech32();
      if (kind === 0) {
        const cert = c.asStakeRegistration()!;
        this.registered.add(credOf(cert.stakeCredential() as never));
        deposits += BigInt(p.keyDeposit);
      } else if (kind === 7) {
        const cert = c.asRegistrationCert()!;
        this.registered.add(credOf(cert.stakeCredential() as never));
        deposits += cert.deposit();
      } else if (kind === 1) {
        const cert = c.asStakeDeregistration()!;
        this.registered.delete(credOf(cert.stakeCredential() as never));
        refunds += BigInt(p.keyDeposit);
      } else if (kind === 8) {
        const cert = c.asUnregistrationCert()!;
        this.registered.delete(credOf(cert.stakeCredential() as never));
        refunds += cert.deposit();
      } else refuse(`certificate kind ${kind} is not modelled by the evaluation ledger`);
    }

    // Withdrawals: only from a registered reward account, for its full balance (always 0 here).
    let withdrawn = 0n;
    for (const [acct, amount] of body.withdrawals() ?? new Map()) {
      if (!this.registered.has(String(acct))) refuse(`withdrawal from unregistered reward account ${acct}`);
      if (amount !== 0n) refuse(`withdrawal of ${amount} from ${acct}, whose balance is 0`);
      withdrawn += amount;
    }

    // Value conservation: inputs + withdrawals + refunds + mint = outputs + fee + deposits (+ donation).
    const outputs = cst.getTransactionOutputs(txCbor).map((o) => ({ ...o, input: { txHash: hash, outputIndex: o.input.outputIndex } }));
    const balance = new Map<string, bigint>();
    for (const u of t.spent) sumAssets(balance, u.output.amount);
    for (const [unit, q] of body.mint() ?? new Map()) add(balance, String(unit), BigInt(q));
    add(balance, "lovelace", withdrawn + refunds - fee - deposits - BigInt(body.donation() ?? 0n));
    for (const o of outputs) sumAssets(balance, o.output.amount, -1n);
    const off = [...balance].filter(([, q]) => q !== 0n);
    if (off.length) refuse(`value not conserved: ${off.map(([u, q]) => `${u === "lovelace" ? u : u.slice(0, 16) + "…"} ${q > 0n ? "+" : ""}${q}`).join(", ")}`);

    // Apply.
    for (const u of t.spent) this.utxos.delete(ref(u.input.txHash, u.input.outputIndex));
    for (const o of outputs) this.utxos.set(ref(hash, o.input.outputIndex), o);
    this.applied.push({ hash, size, fee, budgets });
    return hash;
  }
}

/** A refusal from the evaluation ledger, in the shape the scenario records. */
export function evaluationVerdict(err: unknown): LedgerVerdict {
  if (err instanceof EvaluationRefusal) {
    return { phase2: err.failures.length > 0, failingScripts: err.failingScripts, raw: err.message };
  }
  return { phase2: false, failingScripts: [], raw: err instanceof Error ? err.message : String(err) };
}
