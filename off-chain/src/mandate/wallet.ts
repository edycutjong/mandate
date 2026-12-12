// The Mandate Smart Wallet: a contracts-library Smart Wallet whose only
// spender is our `settings_bound_limit` rule (withdraw-0), parameterised by
// the wallet and by the Mandate Settings NFT. Mint and deposit go through the
// library's `walletMintParts` / `walletDepositParts`.

import {
  applyParamsToScript,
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
  /** The wallet datum as minted (`spenders` = the rule, then the period limit if any). */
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
  const wallet = walletFromParams(params, o.mandateSettings.policyId, o.networkId, o.periodLimit);
  const { script, rule, datum } = wallet;
  const parts = walletMintParts({
    script,
    walletTokenName: tokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: params.admin,
    registerScripts: wallet.period ? [rule, wallet.period.script] : [rule],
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
  const spenders: WalletDatum["spenders"] = [{ scriptHash: ruleHash, data: 0 }];
  if (period) spenders.push({ scriptHash: period.hash, data: spendingPeriodStateToData({ period: 0, accSpend: 0 }) });
  return {
    params,
    script,
    hash,
    address: smartWalletScriptAddress(script, networkId),
    tokenName: params.walletTokenName,
    rule,
    ruleHash,
    datum: { spenders, depositors: [] },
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

/** Lovelace held by a UTxO. */
export function lovelaceOf(utxo: UTxO): bigint {
  return BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
}

/** Deposit lovelace into the wallet (`walletDepositParts`; no depositor scripts). */
export async function depositToWallet(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  wallet: MandateWallet;
  lovelace: bigint;
}): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const walletUtxo = await requireWalletUtxo(o.provider, o.wallet);
  const parts = walletDepositParts({
    script: o.wallet.script,
    walletUtxo,
    // A deposit keeps every spender's Data as it is on chain (the period
    // limit's state may have advanced since the mint).
    datum: withPeriodState(o.wallet, periodStateOf(o.wallet, walletUtxo)),
    deposit: [{ unit: "lovelace", quantity: o.lovelace.toString() }],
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
