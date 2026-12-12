// The Mandate Smart Wallet: a contracts-library Smart Wallet whose spender is
// our `settings_bound_limit` rule (withdraw-0), parameterised by the wallet and
// by the Mandate Settings NFT, and whose depositor is the library's stock
// `asset_deposit_allow_list` with an empty list (ADA-only deposits). Mint and
// deposit go through the library's `walletMintParts` / `walletDepositParts`.

import {
  applyParamsToScript,
  type Asset,
  type BuiltTx,
  deserializeAddress,
  deserializeDatum,
  type NetworkInput,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  assetDepositAllowListScript,
  credentialToData,
  lovelaceSpendingPeriodLimitScript,
  nftNameFromRef,
  SETTINGS_TOKEN_NAME,
  smartWalletScript,
  smartWalletScriptAddress,
  spendingPeriodStateToData,
  type WalletDatum,
  walletDepositParts,
  walletMintParts,
  type WalletParams,
} from "@contracts-library/meshjs";
import { bundledValidator, type Provider } from "./chain.js";
import type { SettingsInstance } from "./settings.js";

/** The payment key hash of a key address (throws for a script address). */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/** Our compiled rule with its four parameters applied. */
export function mandateRuleScript(p: {
  walletHash: string;
  walletTokenName: string;
  settingsPolicy: string;
  settingsTokenName: string;
}): PlutusScript {
  return {
    code: applyParamsToScript(
      bundledValidator("settings_bound_limit.withdraw"),
      [
        credentialToData({ kind: "script", hash: p.walletHash }),
        p.walletTokenName,
        p.settingsPolicy,
        p.settingsTokenName,
      ],
      "Mesh",
    ),
    version: "V3",
  };
}

/**
 * Optional second spender: the library's stock, stateful
 * `lovelace_spending_period_limit` (at most `maxSpend` lovelace per fixed
 * `interval` ms period). Both spenders must approve every spend: Mandate
 * bounds each payment, the period limit bounds their sum.
 */
export type PeriodLimit = { interval: number; maxSpend: number };

export type MandateWallet = {
  params: WalletParams;
  script: PlutusScript;
  hash: string;
  address: string;
  tokenName: string;
  rule: PlutusScript;
  ruleHash: string;
  /**
   * The library's stock `asset_deposit_allow_list` with an EMPTY list, the
   * wallet's only depositor: deposits may add ADA, never a native asset. Without
   * it the library's Deposit needs no signature, and anyone could stuff the
   * wallet with dust tokens until the core's Spend check no longer fits a
   * transaction's budget (measured in docs/INVARIANTS.md, "Token security").
   */
  depositGuard?: PlutusScript;
  depositGuardHash?: string;
  /** The wallet datum as minted (`spenders` = the rule, then the period limit if any; `depositors` = the deposit guard). */
  datum: WalletDatum;
  period?: PeriodLimit & { script: PlutusScript; hash: string };
};

/**
 * Mint the Smart Wallet with `spenders = { settings_bound_limit }` and register
 * the rule's stake credential in the same transaction; the owner is admin.
 */
export async function mintMandateWallet(o: {
  provider: Provider;
  network: NetworkInput;
  networkId: 0 | 1;
  owner: TxWallet;
  ownerKeyHash: string;
  walletConfig: SettingsInstance;
  mandateSettings: SettingsInstance;
  periodLimit?: PeriodLimit;
  /** Default true. Off only where the mint would not fit (see the stacked e2e). */
  depositGuard?: boolean;
}): Promise<{ built: BuiltTx; wallet: MandateWallet }> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const { utxos } = await builder.readPayer(o.owner);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("owner has no UTxO to seed the wallet");
  const seedRef = { txHash: seed.txHash, outputIndex: seed.outputIndex };
  const tokenName = nftNameFromRef(seedRef);
  const params: WalletParams = {
    seedUtxo: seedRef,
    settingsPolicy: o.walletConfig.policyId,
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: tokenName,
    admin: { kind: "key", hash: o.ownerKeyHash },
  };
  const wallet = walletFromParams(params, o.mandateSettings.policyId, o.networkId, o.periodLimit, o.depositGuard ?? true);
  const { script, rule, datum } = wallet;
  const parts = walletMintParts({
    script,
    walletTokenName: tokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: params.admin,
    registerScripts: [rule, ...(wallet.period ? [wallet.period.script] : []), ...(wallet.depositGuard ? [wallet.depositGuard] : [])],
    networkId: o.networkId,
  });
  return { built: await builder.build(parts, { payer: o.owner }), wallet };
}

/**
 * A Mandate wallet from its parameters (e.g. reloaded from a deployment
 * record): the Smart Wallet script, our rule bound to it and to the Mandate
 * Settings policy, and the wallet datum naming the rule as the only spender.
 */
export function walletFromParams(
  params: WalletParams,
  mandateSettingsPolicy: string,
  networkId: 0 | 1,
  periodLimit?: PeriodLimit,
  withDepositGuard = true,
): MandateWallet {
  const script = smartWalletScript(params);
  const hash = resolveScriptHash(script.code, script.version);
  const rule = mandateRuleScript({
    walletHash: hash,
    walletTokenName: params.walletTokenName,
    settingsPolicy: mandateSettingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const ruleHash = resolveScriptHash(rule.code, rule.version);
  const period = periodLimit && (() => {
    const periodScript = lovelaceSpendingPeriodLimitScript({
      wallet: { kind: "script", hash },
      walletTokenName: params.walletTokenName,
      ...periodLimit,
    });
    return { ...periodLimit, script: periodScript, hash: resolveScriptHash(periodScript.code, periodScript.version) };
  })();
  const depositGuard = assetDepositAllowListScript({
    wallet: { kind: "script", hash },
    walletTokenName: params.walletTokenName,
    allowed: [],
  });
  const depositGuardHash = resolveScriptHash(depositGuard.code, depositGuard.version);
  const spenders: WalletDatum["spenders"] = [{ scriptHash: ruleHash, data: 0 }];
  if (period) spenders.push({ scriptHash: period.hash, data: spendingPeriodStateToData({ period: 0, accSpend: 0 }) });
  // Canonical (key-sorted) order: the ledger hashes the datum as built, and an
  // indexer that re-encodes the map in another order would serve a datum whose
  // hash no longer matches (seen on Yaci with two spenders). The library reads
  // `spenders` by key, so the order carries no meaning on chain.
  spenders.sort((a, b) => (a.scriptHash < b.scriptHash ? -1 : a.scriptHash > b.scriptHash ? 1 : 0));
  return {
    params,
    script,
    hash,
    address: smartWalletScriptAddress(script, networkId),
    tokenName: params.walletTokenName,
    rule,
    ruleHash,
    ...(withDepositGuard ? { depositGuard, depositGuardHash } : {}),
    datum: { spenders, depositors: withDepositGuard ? [{ scriptHash: depositGuardHash, data: 0 }] : [] },
    ...(period ? { period } : {}),
  };
}

/** The wallet UTxO (the one carrying the wallet NFT). */
export async function findWalletUtxo(provider: Provider, w: MandateWallet): Promise<UTxO | undefined> {
  const unit = w.hash + w.tokenName;
  const utxos = await provider.fetchAddressUTxOs(w.address);
  return utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
}

/** The wallet UTxO, or an error naming the wallet. */
export async function requireWalletUtxo(provider: Provider, w: MandateWallet): Promise<UTxO> {
  const utxo = await findWalletUtxo(provider, w);
  if (!utxo) throw new Error(`wallet NFT ${w.hash}.${w.tokenName} not found at ${w.address}`);
  return utxo;
}

/**
 * Why the wallet on chain is not the wallet `w` describes, or null when it is:
 * the same `spenders` and `depositors` script hashes, and the stateless marker
 * `0` for the rule and the deposit guard. A script hash check alone cannot see
 * this: the wallet's hash does not depend on its datum, which holds the whole
 * permission set.
 */
export function walletDatumMismatch(w: MandateWallet, walletUtxo: UTxO): string | null {
  const raw = walletUtxo.output.plutusData;
  if (!raw) return "the wallet UTxO has no inline datum";
  type Entry = { k: { bytes: string }; v: { int?: number | bigint } };
  const datum = deserializeDatum(raw) as { fields?: { map?: Entry[] }[] };
  const [spenders, depositors] = [datum.fields?.[0]?.map, datum.fields?.[1]?.map];
  if (!spenders || !depositors) return "the wallet datum is not a WalletDatum";
  const keys = (m: { k: { bytes: string } }[] | { scriptHash: string }[]) =>
    m.map((e) => ("scriptHash" in e ? e.scriptHash : e.k.bytes)).sort().join(",");
  if (keys(spenders) !== keys(w.datum.spenders)) return `spenders on chain {${keys(spenders)}}, expected {${keys(w.datum.spenders)}}`;
  if (keys(depositors) !== keys(w.datum.depositors)) return `depositors on chain {${keys(depositors)}}, expected {${keys(w.datum.depositors)}}`;
  const stateless = [w.ruleHash, ...(w.depositGuardHash ? [w.depositGuardHash] : [])];
  for (const e of [...spenders, ...depositors]) {
    if (stateless.includes(e.k.bytes) && (e.v.int === undefined || BigInt(e.v.int) !== 0n)) return `script ${e.k.bytes} does not hold the stateless marker 0`;
  }
  return null;
}

/** The wallet UTxO, after checking that its datum is the permission set `w` describes. */
export async function requireDeployedWallet(provider: Provider, w: MandateWallet): Promise<UTxO> {
  const utxo = await requireWalletUtxo(provider, w);
  const mismatch = walletDatumMismatch(w, utxo);
  if (mismatch) throw new Error(`wallet ${w.address}: ${mismatch}`);
  return utxo;
}

/** Lovelace held by a UTxO. */
export function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

/** Deposit lovelace into the wallet (`walletDepositParts`, the deposit guard invoked). */
export async function depositToWallet(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  wallet: MandateWallet;
  lovelace: bigint;
  /** Deposit these assets instead of `lovelace` alone (the guard refuses any native asset). */
  assets?: Asset[];
}): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const walletUtxo = await requireWalletUtxo(o.provider, o.wallet);
  const parts = walletDepositParts({
    script: o.wallet.script,
    walletUtxo,
    // A deposit keeps every spender's Data as it is on chain (the period
    // limit's state may have advanced since the mint).
    datum: withPeriodState(o.wallet, periodStateOf(o.wallet, walletUtxo)),
    depositorScripts: o.wallet.depositGuard ? [o.wallet.depositGuard] : [],
    deposit: o.assets ?? [{ unit: "lovelace", quantity: o.lovelace.toString() }],
  });
  return builder.build(parts, { payer: o.payer });
}

/** The period limit's `{period, accSpend}` read from a wallet UTxO's inline datum. */
export type PeriodState = { period: number; accSpend: number };

export function periodStateOf(w: MandateWallet, walletUtxo: UTxO): PeriodState | undefined {
  if (!w.period) return undefined;
  const raw = walletUtxo.output.plutusData;
  if (!raw) throw new Error("wallet UTxO has no inline datum");
  // WalletDatum = Constr 0 [spenders: Map<ScriptHash, Data>, depositors: Map].
  const datum = deserializeDatum(raw) as { fields: { map: { k: { bytes: string }; v: unknown }[] }[] };
  const entry = datum.fields[0]?.map.find((e) => e.k.bytes === w.period!.hash);
  if (!entry) throw new Error(`period limit ${w.period.hash} not in the wallet's spenders`);
  const v = entry.v as { fields: { int: number | bigint }[] };
  return { period: Number(v.fields[0]!.int), accSpend: Number(v.fields[1]!.int) };
}

/** The wallet datum with the period limit's Data set to `state` (unchanged datum if no period limit). */
export function withPeriodState(w: MandateWallet, state: PeriodState | undefined): WalletDatum {
  if (!w.period || !state) return w.datum;
  const hash = w.period.hash;
  return {
    ...w.datum,
    spenders: w.datum.spenders.map((s) => (s.scriptHash === hash ? { scriptHash: hash, data: spendingPeriodStateToData(state) } : s)),
  };
}

/**
 * The period limit's state after a spend of `lovelace` whose validity starts at
 * `validFrom` (the library's rule: periods are fixed `[start, end)` buckets of
 * `interval` ms; the same period accumulates, a later one restarts).
 */
export function nextPeriodState(w: MandateWallet, current: PeriodState, lovelace: bigint, validFrom: number): PeriodState {
  if (!w.period) throw new Error("wallet has no period limit");
  const period = (Math.floor(validFrom / w.period.interval) + 1) * w.period.interval;
  const spent = Number(lovelace);
  return { period, accSpend: current.period === period ? current.accSpend + spent : spent };
}
