// The Mandate Smart Wallet: a contracts-library Smart Wallet whose only
// spender is our `settings_bound_limit` rule (withdraw-0), parameterised by
// the wallet and by the Mandate Settings NFT. Mint and deposit go through the
// library's `walletMintParts` / `walletDepositParts`.

import {
  applyParamsToScript,
  type BuiltTx,
  deserializeAddress,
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
  nftNameFromRef,
  SETTINGS_TOKEN_NAME,
  smartWalletScript,
  smartWalletScriptAddress,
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

export type MandateWallet = {
  params: WalletParams;
  script: PlutusScript;
  hash: string;
  address: string;
  tokenName: string;
  rule: PlutusScript;
  ruleHash: string;
  datum: WalletDatum;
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
  const wallet = walletFromParams(params, o.mandateSettings.policyId, o.networkId);
  const { script, rule, datum } = wallet;
  const parts = walletMintParts({
    script,
    walletTokenName: tokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: params.admin,
    registerScripts: [rule],
    networkId: o.networkId,
  });
  return { built: await builder.build(parts, { payer: o.owner }), wallet };
}

/**
 * A Mandate wallet from its parameters (e.g. reloaded from a deployment
 * record): the Smart Wallet script, our rule bound to it and to the Mandate
 * Settings policy, and the wallet datum naming the rule as the only spender.
 */
export function walletFromParams(params: WalletParams, mandateSettingsPolicy: string, networkId: 0 | 1): MandateWallet {
  const script = smartWalletScript(params);
  const hash = resolveScriptHash(script.code, script.version);
  const rule = mandateRuleScript({
    walletHash: hash,
    walletTokenName: params.walletTokenName,
    settingsPolicy: mandateSettingsPolicy,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const ruleHash = resolveScriptHash(rule.code, rule.version);
  return {
    params,
    script,
    hash,
    address: smartWalletScriptAddress(script, networkId),
    tokenName: params.walletTokenName,
    rule,
    ruleHash,
    datum: { spenders: [{ scriptHash: ruleHash, data: 0 }], depositors: [] },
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
  const parts = walletDepositParts({
    script: o.wallet.script,
    walletUtxo: await requireWalletUtxo(o.provider, o.wallet),
    datum: o.wallet.datum,
    deposit: [{ unit: "lovelace", quantity: o.lovelace.toString() }],
  });
  return builder.build(parts, { payer: o.payer });
}
