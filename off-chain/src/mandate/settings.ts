// Mandate Settings: two contracts-library Settings instances.
//   #1 wallet config: the Smart Wallet's M-of-N floor (members = [agent]),
//      on the reference `settings` validator (WalletConfig has two fields).
//   #2 Mandate policy: our `MandateSettings` on `settings_typed`; the guardian
//      proposes, the owner applies after `apply_delay`.
// Every transaction is assembled from the library's parts (`launchParts`,
// `proposeParts`, `applyParts`, `closeParts`).

import {
  type BuiltTx,
  type Data,
  deserializeDatum,
  guard,
  mConStr,
  mConStr0,
  type NetworkInput,
  type PartEntry,
  type PlutusScript,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  closeParts,
  type Credential,
  launchParts,
  proposalTiming,
  proposeParts,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScript,
  settingsScriptAddress,
  settingsTypedScript,
  walletConfigToData,
} from "@contracts-library/meshjs";
import { buildTx, type Provider } from "./chain.js";

/** The governed spending policy the rule reads from Mandate Settings. */
export type MandatePolicy = {
  /** Largest net lovelace outflow one spend may take from the wallet. */
  maxLovelacePerPayment: bigint;
  /** Bech32 addresses wallet funds may reach (key payment credentials, at most 8). */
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
    mConStr0([p.maxLovelacePerPayment, p.allowedRecipients.map(addressToData), p.expiresAt]),
  ]);
}

/** The wallet-config value of Settings #1: one member (the agent), threshold 1. */
export function walletConfigValue(agentKeyHash: string): Data {
  return walletConfigToData({ members: [agentKeyHash], threshold: 1 });
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  list?: PlutusJson[];
  map?: { k: PlutusJson; v: PlutusJson }[];
  bytes?: string;
};

/** Mesh `Data` from the JSON form of a deserialised datum (structure kept exactly). */
function jsonToData(j: PlutusJson): Data {
  // `constructor` must be an OWN key: every object inherits `Object` as `.constructor`.
  if (Object.hasOwn(j, "constructor")) return mConStr(Number(j.constructor), (j.fields ?? []).map(jsonToData));
  if (j.int !== undefined) return BigInt(j.int);
  if (j.bytes !== undefined) return j.bytes;
  if (j.list !== undefined) return j.list.map(jsonToData);
  if (j.map !== undefined) return new Map(j.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  throw new Error(`unsupported datum node ${JSON.stringify(j)}`);
}

/**
 * Decoded DISPLAY view of a Mandate policy: recipients as payment key hashes.
 * Never an authorization input: the chain (and the Critic's `parsePolicy`)
 * compares FULL addresses, stake credential included.
 */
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
    recipientKeyHashes: allowed.list.map((a, i) => {
      const hash = a.fields?.[0]?.fields?.[0]?.bytes;
      if (hash === undefined) throw new Error(`allowed recipient ${i} is not an Address`);
      return hash;
    }),
    expiresAt: BigInt(expires.int),
  };
}

const some = (v: PlutusJson | undefined) =>
  Number(v?.constructor) === 0 ? (v?.fields?.[0] ?? null) : null;

/** Decode a Mandate Settings datum: `current`, and the pending `next` if any. */
export function decodeMandateSettings(datumCbor: string): {
  current: MandateSettingsView;
  next: MandateSettingsView | null;
  nextApply: number | null;
} {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const nextValue = some(next);
  const applyValue = some(nextApply);
  return {
    current: decodePolicy(current),
    next: nextValue ? decodePolicy(nextValue) : null,
    nextApply: applyValue?.int !== undefined ? Number(applyValue.int) : null,
  };
}

/** The raw `SettingsDatum` on chain, as the library's parts take it. */
export function settingsDatumOf(utxo: UTxO): SettingsDatum {
  if (!utxo.output.plutusData) throw new Error("Settings UTxO has no inline datum");
  const json = deserializeDatum<PlutusJson>(utxo.output.plutusData);
  const [current, next, nextApply] = json.fields ?? [];
  if (current === undefined) throw new Error("Settings datum has no `current`");
  const nextValue = some(next);
  const applyValue = some(nextApply);
  return {
    current: jsonToData(current),
    next: nextValue ? jsonToData(nextValue) : null,
    nextApply: applyValue?.int !== undefined ? Number(applyValue.int) : null,
  };
}

/** Lovelace locked with each Settings NFT (room for a pending `next` as large as `current`). */
export const SETTINGS_MIN_LOVELACE = 5_000_000n;

export type SettingsInstance = {
  params: SettingsParams;
  script: PlutusScript;
  policyId: string;
  address: string;
};

/** Derive a Settings instance (script, policy id = NFT policy, address) from its parameters. */
export function settingsInstance(params: SettingsParams, typed: boolean, networkId: 0 | 1): SettingsInstance {
  const script = typed ? settingsTypedScript(params) : settingsScript(params);
  return {
    params,
    script,
    policyId: resolveScriptHash(script.code, script.version),
    address: settingsScriptAddress(script, networkId),
  };
}

/** The UTxO holding a Settings instance's NFT (undefined if none). */
export async function findSettings(provider: Provider, s: SettingsInstance): Promise<UTxO | undefined> {
  const unit = s.policyId + SETTINGS_TOKEN_NAME;
  const utxos = await provider.fetchAddressUTxOs(s.address);
  return utxos.find((u) => u.output.amount.some((a) => a.unit === unit));
}

/** The Settings UTxO, or an error naming the instance. */
export async function requireSettings(provider: Provider, s: SettingsInstance): Promise<UTxO> {
  const utxo = await findSettings(provider, s);
  if (!utxo) throw new Error(`Settings NFT ${s.policyId} not found at ${s.address}`);
  return utxo;
}

/**
 * Launch a Settings instance from the payer's first UTxO (the one-shot seed).
 * `typed` = the library's `settings_typed` validator (single-field records);
 * otherwise the reference `settings` validator (any value). `proposeAuth` is a
 * key or a script credential (a script is authorised by a withdraw-0 of it).
 */
export async function launchSettingsInstance(o: {
  provider: Provider;
  network: NetworkInput;
  networkId: 0 | 1;
  payer: TxWallet;
  typed: boolean;
  proposeAuth: Credential;
  applyAuth: Credential;
  applyDelay: number;
  value: Data;
}): Promise<{ built: BuiltTx; settings: SettingsInstance }> {
  const builder = new TxBuilder({ network: o.network, provider: o.provider });
  const { utxos } = await builder.readPayer(o.payer);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("payer has no UTxO to seed Settings");
  const params: SettingsParams = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    proposeAuth: o.proposeAuth,
    applyAuth: o.applyAuth,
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
    minUtxoLovelace: SETTINGS_MIN_LOVELACE,
  });
  return { built: await builder.build(parts, { payer: o.payer }), settings };
}

/**
 * Propose a new Mandate policy (`proposeParts`). The transaction presents
 * `auth` (default: the instance's `proposeAuth`); presenting any other
 * credential is refused by the Settings validator. Returns when the proposal
 * may be applied (`next_apply`).
 */
export async function proposePolicy(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  settings: SettingsInstance;
  settingsUtxo: UTxO;
  policy: MandatePolicy;
  validFrom: number;
  auth?: Credential;
  authorizer?: ScriptAuthorizer;
  /** Extra required signers (e.g. the guardian or owner key a script authorizer checks). */
  signers?: string[];
  evaluate?: boolean;
}): Promise<{ built: BuiltTx; applyAfter: number }> {
  const timing = { validFrom: o.validFrom, applyDelay: o.settings.params.applyDelay };
  const parts = proposeParts({
    ...timing,
    script: o.settings.script,
    settingsUtxo: o.settingsUtxo,
    datum: settingsDatumOf(o.settingsUtxo),
    newValue: mandateSettingsToData(o.policy),
    proposeAuth: o.auth ?? o.settings.params.proposeAuth,
    authorizer: o.authorizer,
  });
  for (const keyHash of o.signers ?? []) parts.push(guard.pubKey({ keyHash }));
  return {
    built: await buildTx({ ...o, parts }),
    applyAfter: proposalTiming(timing).nextApply,
  };
}

/**
 * Apply the pending proposal (`applyParts`), presenting `auth` (default: the
 * instance's `applyAuth`). `datum` overrides the datum the library's own
 * client-side checks see (the on-chain datum is what the validator checks).
 */
export async function applyPolicy(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  settings: SettingsInstance;
  settingsUtxo: UTxO;
  validFrom: number;
  auth?: Credential;
  datum?: SettingsDatum;
  evaluate?: boolean;
}): Promise<BuiltTx> {
  const parts = applyParts({
    script: o.settings.script,
    settingsUtxo: o.settingsUtxo,
    datum: o.datum ?? settingsDatumOf(o.settingsUtxo),
    validFrom: o.validFrom,
    applyAuth: o.auth ?? o.settings.params.applyAuth,
  });
  return buildTx({ ...o, parts });
}

/** Close a Settings instance (`closeParts`: burns the NFT), presenting `auth`. */
export async function closeSettings(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  settings: SettingsInstance;
  settingsUtxo: UTxO;
  auth?: Credential;
  evaluate?: boolean;
}): Promise<BuiltTx> {
  const parts: PartEntry[] = closeParts({
    script: o.settings.script,
    settingsUtxo: o.settingsUtxo,
    applyAuth: o.auth ?? o.settings.params.applyAuth,
  });
  return buildTx({ ...o, parts });
}
