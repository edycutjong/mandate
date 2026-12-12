// `just demo --preprod-eval`: the whole demo (deploy + scenario) against
// Cardano PREPROD's own script evaluator, with NO tADA and NOTHING submitted.
//
// An evaluation ledger holds the UTxO set in memory. The three role keys
// start with made-up UTxOs (ids that are no transaction on preprod). Every
// transaction the unchanged deploy/scenario code hands to `submitTx`:
//   1. passes these phase-1 ledger checks, re-done here: inputs exist and are
//      unspent, size <= max, declared execution units <= the per-tx max, fee >=
//      the minimum for its size and declared units (exact rationals), collateral
//      (key addresses, input cap, >= collateral %, total collateral), the current
//      preprod slot inside the validity range, withdrawals only from reward
//      accounts registered BEFORE the tx and for their full (zero) balance, no
//      double registration / unregistered deregistration, a VALID Ed25519
//      witness over the body hash for every key-address input, collateral input,
//      required signer, key withdrawal and witnessed key certificate, a redeemer
//      for every script input / Plutus mint / script withdrawal / witnessed script
//      certificate, and value conservation (lovelace incl. withdrawals, deposits,
//      refunds and fee; every native asset incl. mint);
//   2. runs through preprod's node-side evaluator (Ogmios `evaluateTransaction`
//      via Koios, keyless), every input it touches passed as `additionalUtxo`,
//      under preprod's live protocol parameters, cost models and clock; each
//      redeemer's declared budget must cover what preprod measured;
//   3. if all pass, is applied in memory: inputs spent, outputs added, reward
//      state committed. A refused transaction changes nothing.
// What is NOT done: consensus, block inclusion, the remaining ledger rules
// (e.g. min-ADA per output, network-id, script data hash, native scripts,
// auxiliary data hash). No transaction exists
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
    const sortedInputs = sortInputs(spent);
    const withdrawals = sortWithdrawals(
      [...(body.withdrawals()?.keys() ?? [])].map((k) => {
        const c = cst.RewardAddress.fromAddress(cst.Address.fromBech32(String(k)))!.getPaymentCredential();
        return { script: c.type === 1, hash: String(c.hash) };
      }),
    );
    const policies = mintPolicies(body);
    const certs = body.certs()?.values() ?? [];
    return failures.map((f) => {
      const at = `${f.purpose}[${f.index}]`;
      if (f.purpose === "spend") {
        const u = sortedInputs[f.index];
        return u ? `${at} script ${paymentCred(u.output.address)?.hash ?? "?"} (input ${ref(u.input.txHash, u.input.outputIndex)})` : at;
      }
      if (f.purpose === "withdraw") return withdrawals[f.index] ? `${at} script ${withdrawals[f.index]!.hash}` : at;
      if (f.purpose === "mint") return policies[f.index] ? `${at} script ${policies[f.index]}` : at;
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

    // ---- Phase 1, before any script runs (as the node orders it) ----
    if (t.missing.length) refuse(`unknown or spent input(s) ${t.missing.join(", ")}`);

    // Size, declared execution units, fee (exact rationals, as the ledger computes it).
    const size = txCbor.length / 2;
    if (size > p.maxTxSize) refuse(`size ${size} B over max ${p.maxTxSize} B`);
    const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
    const purposeOf = ["spend", "mint", "publish", "withdraw", "vote", "propose"];
    let mem = 0n;
    let steps = 0n;
    for (const r of redeemers) {
      mem += r.exUnits().mem();
      steps += r.exUnits().steps();
    }
    if (mem > BigInt(p.maxTxExMem) || steps > BigInt(p.maxTxExSteps)) refuse(`execution units ${mem}/${steps} over the per-tx max`);
    // No reference script is ever touched (toOgmiosUtxo refuses scriptRef), so the Conway
    // reference-script fee term is zero.
    const fee = body.fee();
    const minFee = ceilRational(
      [ratio(p.minFeeA), BigInt(size)],
      [ratio(p.minFeeB), 1n],
      [ratio(p.priceMem), mem],
      [ratio(p.priceStep), steps],
    );
    if (fee < minFee) refuse(`fee ${fee} below the minimum ${minFee}`);

    // Collateral: present when scripts run, key-address inputs only, within the input cap, >= collateral % of the fee.
    if (redeemers.length) {
      if (!t.collateral.length) refuse("scripts but no collateral");
      if (t.collateral.length > p.maxCollateralInputs) refuse(`${t.collateral.length} collateral inputs over the max ${p.maxCollateralInputs}`);
      if (t.collateral.some((u) => paymentCred(u.output.address)?.kind !== "key")) refuse("a collateral input is not at a key address");
      const coll = t.collateral.reduce((s, u) => s + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0), 0n);
      const ret = BigInt(body.collateralReturn()?.amount().coin() ?? 0n);
      if ((coll - ret) * 100n < fee * BigInt(p.collateralPercent)) refuse(`collateral ${coll - ret} under ${p.collateralPercent}% of the fee`);
      const total = body.totalCollateral();
      if (total !== undefined && total !== coll - ret) refuse(`total collateral ${total} is not the collateral balance ${coll - ret}`);
    }

    // Validity range against preprod's current slot.
    const tip = await this.tipWith();
    const from = body.validityStartInterval();
    const ttl = body.ttl();
    if (from !== undefined && tip.slot < Number(from)) refuse(`not valid before slot ${from} (preprod is at ${tip.slot})`);
    if (ttl !== undefined && tip.slot >= Number(ttl)) refuse(`expired at slot ${ttl} (preprod is at ${tip.slot})`);

    // Withdrawals, against the reward state BEFORE this transaction: registered accounts only, full (zero) balance.
    const withdrawals = [...(body.withdrawals() ?? new Map<string, bigint>())].map(([acct, amount]) => {
      const c = cst.RewardAddress.fromAddress(cst.Address.fromBech32(String(acct)))!.getPaymentCredential();
      return { acct: String(acct), amount: BigInt(amount), script: c.type === 1, hash: String(c.hash) };
    });
    let withdrawn = 0n;
    for (const w of withdrawals) {
      if (!this.registered.has(w.acct)) refuse(`withdrawal from unregistered reward account ${w.acct}`);
      if (w.amount !== 0n) refuse(`withdrawal of ${w.amount} from ${w.acct}, whose balance is 0`);
      withdrawn += w.amount;
    }

    // Certificates, on a copy of the reward state committed only if the transaction is applied.
    const registered = new Set(this.registered);
    const certCreds: { kind: number; script: boolean; hash: string; witnessed: boolean }[] = [];
    let deposits = 0n;
    let refunds = 0n;
    for (const c of body.certs()?.values() ?? []) {
      const kind = Number(c.kind());
      const cred = (
        kind === 0 ? c.asStakeRegistration() : kind === 7 ? c.asRegistrationCert() : kind === 1 ? c.asStakeDeregistration() : kind === 8 ? c.asUnregistrationCert() : undefined
      )?.stakeCredential() as { type: number; hash: string } | undefined;
      if (!cred) refuse(`certificate kind ${kind} is not modelled by the evaluation ledger`);
      const acct = cst.RewardAddress.fromCredentials(cst.NetworkId.Testnet, { type: cred!.type, hash: cred!.hash } as never).toAddress().toBech32();
      const registering = kind === 0 || kind === 7;
      if (registering && registered.has(acct)) refuse(`registration of the already registered ${acct}`);
      if (!registering && !registered.has(acct)) refuse(`deregistration of the unregistered ${acct}`);
      if (registering) registered.add(acct);
      else registered.delete(acct);
      if (kind === 0) deposits += BigInt(p.keyDeposit);
      if (kind === 7) deposits += c.asRegistrationCert()!.deposit();
      if (kind === 1) refunds += BigInt(p.keyDeposit);
      if (kind === 8) refunds += c.asUnregistrationCert()!.deposit();
      // A Shelley stake registration (kind 0) needs no witness; every other modelled kind does.
      certCreds.push({ kind, script: cred!.type === 1, hash: String(cred!.hash), witnessed: kind !== 0 });
    }

    // Witnesses: key-address inputs, collateral, required signers, key withdrawals and key certificates,
    // each with a VALID Ed25519 signature over the body hash.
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
    for (const w of withdrawals) if (!w.script) needed.add(w.hash);
    for (const c of certCreds) if (c.witnessed && !c.script) needed.add(c.hash);
    for (const k of needed) if (!signed.has(k)) refuse(`missing a witness for key ${k}`);

    // Every script-locked input, Plutus mint, script withdrawal and witnessed script certificate has a redeemer.
    const has = (purpose: string, index: number) => redeemers.some((r) => purposeOf[Number(r.tag())] === purpose && Number(r.index()) === index);
    sortInputs(t.spent).forEach((u, i) => {
      if (paymentCred(u.output.address)?.kind === "script" && !has("spend", i)) refuse(`script input ${ref(u.input.txHash, u.input.outputIndex)} has no redeemer`);
    });
    sortWithdrawals(withdrawals).forEach((w, i) => {
      if (w.script && !has("withdraw", i)) refuse(`script withdrawal ${w.acct} has no redeemer`);
    });
    mintPolicies(body).forEach((policy, i) => {
      if (!has("mint", i)) refuse(`mint under policy ${policy} has no redeemer (native scripts are not modelled)`);
    });
    certCreds.forEach((c, i) => {
      if (c.witnessed && c.script && !has("publish", i)) refuse(`script certificate ${i} has no redeemer`);
    });

    // Value conservation: inputs + withdrawals + refunds + mint = outputs + fee + deposits (+ donation).
    const outputs = cst.getTransactionOutputs(txCbor).map((o) => ({ ...o, input: { txHash: hash, outputIndex: o.input.outputIndex } }));
    const balance = new Map<string, bigint>();
    for (const u of t.spent) sumAssets(balance, u.output.amount);
    for (const [unit, q] of body.mint() ?? new Map()) add(balance, String(unit), BigInt(q));
    add(balance, "lovelace", withdrawn + refunds - fee - deposits - BigInt(body.donation() ?? 0n));
    for (const o of outputs) sumAssets(balance, o.output.amount, -1n);
    const off = [...balance].filter(([, q]) => q !== 0n);
    if (off.length) refuse(`value not conserved: ${off.map(([u, q]) => `${u === "lovelace" ? u : u.slice(0, 16) + "…"} ${q > 0n ? "+" : ""}${q}`).join(", ")}`);

    // ---- Phase 2: preprod's evaluator runs every script ----
    const { budgets, failures } = await this.evaluateWith(txCbor, this.additionalUtxo(txCbor));
    if (failures.length) refuse("phase-2 script failure on preprod's evaluator", failures, this.nameFailures(tx, t.spent, failures));
    // Each redeemer's declared budget must cover what preprod measured.
    for (const r of redeemers) {
      const purpose = purposeOf[Number(r.tag())] ?? `tag ${r.tag()}`;
      const measured = budgets.find((b) => b.purpose === purpose && b.index === Number(r.index()));
      if (!measured) refuse(`preprod's evaluator returned no budget for ${purpose}[${r.index()}]`);
      if (r.exUnits().mem() < BigInt(measured!.memory) || r.exUnits().steps() < BigInt(measured!.cpu)) {
        refuse(`${purpose}[${r.index()}] declares ${r.exUnits().mem()}/${r.exUnits().steps()} but preprod measured ${measured!.memory}/${measured!.cpu}`);
      }
    }

    // Apply: inputs spent, outputs added, reward state committed.
    for (const u of t.spent) this.utxos.delete(ref(u.input.txHash, u.input.outputIndex));
    for (const o of outputs) this.utxos.set(ref(hash, o.input.outputIndex), o);
    this.registered.clear();
    for (const a of registered) this.registered.add(a);
    this.applied.push({ hash, size, fee, budgets });
    return hash;
  }
}

/** A JS number from the protocol parameters as an exact rational (decimal expansion). */
function ratio(x: number): [bigint, bigint] {
  const [whole, frac = ""] = String(x).split(".");
  if (String(x).includes("e")) throw new Error(`protocol parameter ${x} in exponent form is not supported`);
  const den = 10n ** BigInt(frac.length);
  return [BigInt(whole!) * den + (whole!.startsWith("-") ? -1n : 1n) * BigInt(frac || "0"), den];
}

/** ceil(sum of rational * integer). */
function ceilRational(...terms: [[bigint, bigint], bigint][]): bigint {
  let num = 0n;
  let den = 1n;
  for (const [[n, d], k] of terms) {
    num = num * d + n * k * den;
    den *= d;
  }
  return (num + den - 1n) / den;
}

/** Inputs in ledger order: by (tx hash, index). */
function sortInputs(us: UTxO[]): UTxO[] {
  return [...us].sort((a, b) =>
    a.input.txHash === b.input.txHash ? a.input.outputIndex - b.input.outputIndex : a.input.txHash < b.input.txHash ? -1 : 1,
  );
}

/** Reward accounts in ledger order: script credentials before key credentials, then by hash. */
function sortWithdrawals<T extends { script: boolean; hash: string }>(ws: T[]): T[] {
  return [...ws].sort((a, b) => (a.script !== b.script ? (a.script ? -1 : 1) : a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
}

/** Minting policy ids in ledger order. */
function mintPolicies(body: cst.TransactionBody): string[] {
  return [...new Set([...(body.mint()?.keys() ?? [])].map((id) => String(id).slice(0, 56)))].sort();
}

/** A refusal from the evaluation ledger, in the shape the scenario records. */
export function evaluationVerdict(err: unknown): LedgerVerdict {
  if (err instanceof EvaluationRefusal) {
    return { phase2: err.failures.length > 0, failingScripts: err.failingScripts, raw: err.message };
  }
  return { phase2: false, failingScripts: [], raw: err instanceof Error ? err.message : String(err) };
}
