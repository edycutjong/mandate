// Mandate off-chain composition: two contracts-library Settings instances, a
// contracts-library Smart Wallet and our own withdraw-0 spender rule
// (`settings_bound_limit`). Every transaction is assembled from the library's
// MeshJS parts (`launchParts`, `proposeParts`, `applyParts`, `walletMintParts`,
// `walletDepositParts`, `walletSpendParts`) and built with a Mesh `TxBuilder`.

import {
  applyParamsToScript,
  type Asset,
  type BuiltTx,
  cst,
  type Data,
  deserializeAddress,
  deserializeDatum,
  type IEvaluator,
  mConStr0,
  type NetworkInput,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  credentialToData,
  launchParts,
  nftNameFromRef,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  settingsTypedScript,
  smartWalletScript,
  smartWalletScriptAddress,
  type WalletDatum,
  walletConfigToData,
  walletDepositParts,
  walletMintParts,
  type WalletParams,
  walletSpendParts,
} from "@contracts-library/meshjs";
import { bundledBlueprint } from "./blueprint.generated.js";
import { findValidator, type GiftCardProvider } from "./contract.js";

export type Provider = GiftCardProvider;

/** The governed spending policy the rule reads from Mandate Settings `current`. */
export type MandatePolicy = {
  /** Largest net lovelace outflow one spend may take from the wallet. */
  maxLovelacePerPayment: bigint;
  /** Bech32 addresses wallet funds may reach. */
  allowedRecipients: string[];
  /** POSIX ms after which the mandate spends nothing. */
  expiresAt: bigint;
};

/**
 * `MandateSettings { policy: MandatePolicy }`: a single-field record, the
 * `Constr(0, [_])` shape the library's `settings_typed` validator admits.
 */
export function mandateSettingsToData(p: MandatePolicy): Data {
  return mConStr0([
    mConStr0([
      p.maxLovelacePerPayment,
      p.allowedRecipients.map(addressToData),
      p.expiresAt,
    ]),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  list?: PlutusJson[];
  bytes?: string;
};

/** Decoded view of a Mandate Settings datum (recipients as payment key hashes). */
export type MandateSettingsView = {
  maxLovelacePerPayment: bigint;
  recipientKeyHashes: string[];
  expiresAt: bigint;
};

function decodePolicy(value: PlutusJson | undefined): MandateSettingsView {
  const policy = value?.fields?.[0];
  const [cap, allowed, expires] = policy?.fields ?? [];
  if (
    Number(value?.constructor) !== 0 ||
    Number(policy?.constructor) !== 0 ||
    cap?.int === undefined ||
    allowed?.list === undefined ||
    expires?.int === undefined
  ) {
    throw new Error("Settings value is not a MandateSettings record");
  }
  return {
    maxLovelacePerPayment: BigInt(cap.int),
    recipientKeyHashes: allowed.list.map((a) => a.fields?.[0]?.fields?.[0]?.bytes ?? "?"),
    expiresAt: BigInt(expires.int),
  };
}

/** Decode a Mandate Settings UTxO datum: `current`, and the pending `next` if any. */
export function decodeMandateSettings(datumCbor: string): {
  current: MandateSettingsView;
  next: MandateSettingsView | null;
  nextApply: number | null;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const some = (v: PlutusJson | undefined) =>
    Number(v?.constructor) === 0 ? (v?.fields?.[0] ?? null) : null;
  const nextValue = some(next);
  const applyValue = some(nextApply);
  return {
    current: decodePolicy(current),
    next: nextValue ? decodePolicy(nextValue) : null,
    nextApply: applyValue?.int !== undefined ? Number(applyValue.int) : null,
  };
}

export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/** Our compiled rule, with its four parameters applied. */
export function mandateRuleScript(p: {
  walletHash: string;
  walletTokenName: string;
  settingsPolicy: string;
  settingsTokenName: string;
}): PlutusScript {
  if (!bundledBlueprint) throw new Error("No blueprint bundled: run `just build` first");
  const code = findValidator(bundledBlueprint, "settings_bound_limit.withdraw");
  return {
    code: applyParamsToScript(
      code,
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

/** Lovelace locked with each Settings NFT. */
export const SETTINGS_MIN_LOVELACE = 5_000_000n;

export type SettingsInstance = {
  params: SettingsParams;
  script: PlutusScript;
  policyId: string;
  address: string;
};

function settingsInstance(
  params: SettingsParams,
  typed: boolean,
  networkId: 0 | 1,
): SettingsInstance {
  const script = typed ? settingsTypedScript(params) : settingsScript(params);
  return {
    params,
    script,
    policyId: resolveScriptHash(script.code, script.version),
    address: settingsScriptAddress(script, networkId),
  };
}

/** The UTxO holding a Settings instance's NFT (or undefined if none yet). */
export async function findSettings(
  provider: Provider,
  s: SettingsInstance,
): Promise<UTxO | undefined> {
  const unit = s.policyId + SETTINGS_TOKEN_NAME;
  const utxos = await provider.fetchAddressUTxOs(s.address);
  return utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
}

/**
 * Launch a Settings instance from the payer's first UTxO.
 * `typed` = the library's `settings_typed` validator (single-field records);
 * otherwise the reference `settings` validator (any value).
 */
export async function launchSettingsInstance(o: {
  provider: Provider;
  network: NetworkInput;
  networkId: 0 | 1;
  payer: TxWallet;
  typed: boolean;
  proposeKeyHash: string;
  applyKeyHash: string;
  applyDelay: number;
  value: Data;
}): Promise<{ built: BuiltTx; settings: SettingsInstance }> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const { utxos } = await builder.readPayer(o.payer);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("payer has no UTxO to seed Settings");
  const params: SettingsParams = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    proposeAuth: { kind: "key", hash: o.proposeKeyHash },
    applyAuth: { kind: "key", hash: o.applyKeyHash },
    applyDelay: o.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
  const settings = settingsInstance(params, o.typed, o.networkId);
  const parts = launchParts({
    script: settings.script,
    seedUtxo: toMeshUtxo(seed),
    datum: { current: o.value, next: null, nextApply: null },
    applyAuth: params.applyAuth,
    networkId: o.networkId,
    // Room for a pending `next` policy as large as `current` (Propose keeps lovelace).
    minUtxoLovelace: SETTINGS_MIN_LOVELACE,
  });
  return { built: await builder.build(parts, { payer: o.payer }), settings };
}

export function walletConfigValue(agentKeyHash: string): Data {
  return walletConfigToData({ members: [agentKeyHash], threshold: 1 });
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

/** Mint the Smart Wallet with `spenders = { settings_bound_limit }`; owner is admin. */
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
  const script = smartWalletScript(params);
  const hash = resolveScriptHash(script.code, script.version);
  const rule = mandateRuleScript({
    walletHash: hash,
    walletTokenName: tokenName,
    settingsPolicy: o.mandateSettings.policyId,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
  const ruleHash = resolveScriptHash(rule.code, rule.version);
  const datum: WalletDatum = {
    spenders: [{ scriptHash: ruleHash, data: 0 }],
    depositors: [],
  };
  const parts = walletMintParts({
    script,
    walletTokenName: tokenName,
    seedUtxo: toMeshUtxo(seed),
    datum,
    admin: params.admin,
    registerScripts: [rule],
    networkId: o.networkId,
  });
  return {
    built: await builder.build(parts, { payer: o.owner }),
    wallet: {
      params,
      script,
      hash,
      address: smartWalletScriptAddress(script, o.networkId),
      tokenName,
      rule,
      ruleHash,
      datum,
    },
  };
}

/** The wallet UTxO (the one carrying the wallet NFT). */
export async function findWalletUtxo(
  provider: Provider,
  w: MandateWallet,
): Promise<UTxO | undefined> {
  const unit = w.hash + w.tokenName;
  const utxos = await provider.fetchAddressUTxOs(w.address);
  return utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
}

export async function depositToWallet(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  wallet: MandateWallet;
  lovelace: bigint;
}): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const walletUtxo = await findWalletUtxo(o.provider, o.wallet);
  if (!walletUtxo) throw new Error("wallet UTxO not found");
  const parts = walletDepositParts({
    script: o.wallet.script,
    walletUtxo,
    datum: o.wallet.datum,
    deposit: [{ unit: "lovelace", quantity: o.lovelace.toString() }],
  });
  return builder.build(parts, { payer: o.payer });
}

function subtractLovelace(amount: Asset[], lovelace: bigint): Asset[] {
  return amount.map((a) =>
    a.unit === "lovelace"
      ? { unit: a.unit, quantity: (BigInt(a.quantity) - lovelace).toString() }
      : { ...a },
  );
}

/**
 * Validity window of an agent payment, from the latest block. The rule needs a
 * finite upper bound (I7), and the ledger only accepts one it can translate to
 * a slot: about 3k/f slots past the tip, i.e. 300 s on the local Yaci devnet
 * (k = 100, f = 1, 1 s slots) and 36 h on preprod. Two minutes fits both.
 */
export const PAYMENT_TTL_MS = 2 * 60 * 1000;

/**
 * The agent's payment: `walletSpendParts` (M-of-N floor = the agent key, the
 * rule invoked as withdraw-0) plus the Mandate Settings reference input the
 * rule reads. The agent pays the fee and puts up collateral. The validity
 * range must be finite: the rule rejects a spend whose upper bound is not, or
 * reaches past the mandate's `expires_at` (I7).
 */
export function agentPaymentParts(o: {
  wallet: MandateWallet;
  walletUtxo: UTxO;
  walletConfigUtxo: UTxO;
  mandateSettingsUtxo: UTxO | null;
  agentKeyHash: string;
  payTo: string;
  lovelace: bigint;
  /** POSIX ms; at or before the current chain time. */
  validFrom: number;
  /** POSIX ms; finite and not after the mandate's `expires_at`. */
  validUntil: number;
}): PartEntry[] {
  return [
    walletSpendParts({
      script: o.wallet.script,
      walletUtxo: o.walletUtxo,
      settingsUtxo: o.walletConfigUtxo,
      datum: o.wallet.datum,
      payoutAddress: o.payTo,
      payoutAmount: [{ unit: "lovelace", quantity: o.lovelace.toString() }],
      changeAmount: subtractLovelace(o.walletUtxo.output.amount, o.lovelace),
      signers: [o.agentKeyHash],
      spenderScripts: [o.wallet.rule],
      validFrom: o.validFrom,
      validUntil: o.validUntil,
    }),
    o.mandateSettingsUtxo ? referenceInput({ utxo: o.mandateSettingsUtxo }) : false,
  ];
}

const REDEEMER_TAGS = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"] as const;

/**
 * An evaluator that runs nothing: it gives every redeemer of the transaction
 * the same fixed budget, so the transaction reaches the node unevaluated.
 */
export function fixedBudgetEvaluator(
  budget = { mem: 3_000_000, steps: 1_000_000_000 },
): IEvaluator {
  return {
    async evaluateTx(tx: string) {
      const redeemers = cst.deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
      return redeemers.map((r) => ({
        tag: REDEEMER_TAGS[Number(r.tag())]!,
        index: Number(r.index()),
        budget,
      }));
    },
  };
}

/**
 * Build the agent's payment. `evaluate: false` skips the local script
 * evaluation (every redeemer gets a fixed budget), so a violating
 * transaction can be handed to the node and rejected by the ledger itself.
 */
export async function buildAgentPayment(o: {
  provider: Provider;
  network: NetworkInput;
  agent: TxWallet;
  parts: PartEntry[];
  evaluate?: boolean;
}): Promise<BuiltTx> {
  const builder = new TxBuilder({
    network: o.network,
    provider: o.provider,
    ...(o.evaluate === false ? { evaluator: fixedBudgetEvaluator() } : {}),
  });
  return builder.build(o.parts, { payer: o.agent });
}

/** Guardian proposes a new Mandate policy (`proposeParts`); returns when it may be applied. */
export async function proposePolicy(o: {
  provider: Provider;
  network: NetworkInput;
  guardian: TxWallet;
  settings: SettingsInstance;
  settingsUtxo: UTxO;
  current: SettingsDatum;
  policy: MandatePolicy;
  validFrom: number;
}): Promise<{ built: BuiltTx; applyAfter: number }> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const timing = { validFrom: o.validFrom, applyDelay: o.settings.params.applyDelay };
  const parts = proposeParts({
    ...timing,
    script: o.settings.script,
    settingsUtxo: o.settingsUtxo,
    datum: o.current,
    newValue: mandateSettingsToData(o.policy),
    proposeAuth: o.settings.params.proposeAuth,
  });
  return {
    built: await builder.build(parts, { payer: o.guardian }),
    applyAfter: proposalTiming(timing).nextApply,
  };
}

/** Owner applies the pending proposal (`applyParts`). */
export async function applyPolicy(o: {
  provider: Provider;
  network: NetworkInput;
  owner: TxWallet;
  settings: SettingsInstance;
  settingsUtxo: UTxO;
  current: SettingsDatum;
  validFrom: number;
}): Promise<BuiltTx> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const parts = applyParts({
    script: o.settings.script,
    settingsUtxo: o.settingsUtxo,
    datum: o.current,
    validFrom: o.validFrom,
    applyAuth: o.settings.params.applyAuth,
  });
  return builder.build(parts, { payer: o.owner });
}

/** A rejected build or submit: the error text and the scripts' trace output. */
export type Rejection = { message: string; scriptLogs: string[]; causes: string[] };

/** Collect the error message and every failed script's logs (traces) from an error chain. */
export function explainRejection(err: unknown): Rejection {
  const logs: string[] = [];
  const causes: string[] = [];
  const seen = new Set<unknown>();
  const visit = (e: unknown) => {
    if (e === null || typeof e !== "object" || seen.has(e)) return;
    seen.add(e);
    if (e !== err && e instanceof Error) causes.push(e.message);
    const o = e as { failures?: { logs?: string[] }[]; details?: unknown; cause?: unknown };
    for (const f of o.failures ?? []) logs.push(...(f.logs ?? []));
    visit(o.details);
    visit(o.cause);
  };
  visit(err);
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return { message, scriptLogs: [...new Set(logs)], causes };
}
