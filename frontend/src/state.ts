// The dashboard's data layer. Three sources, never mixed and never invented:
//
//   preprod       LIVE. The deployment record (off-chain/deployments/preprod.json,
//                 written by `just deploy-preprod`) names the wallet and the
//                 Mandate Settings; the wallet balance and the Settings datum are
//                 read from preprod on every request (Koios keyless, or Blockfrost),
//                 and every recorded transaction's confirmations are asked of Koios.
//                 The attempts come from docs/preprod-demo-log.json (`just demo --preprod`).
//   preprod-eval  RECORDED. docs/preprod-eval-demo-log.json: the same deploy + demo
//                 run through preprod's own script evaluator over an in-memory
//                 ledger. Nothing in it was submitted, so it carries no tx hash.
//   devnet        RECORDED, plus LIVE while the local Yaci devnet that ran
//                 `just demo` still answers (off-chain/.demo/, gitignored).
//
// A network with no data gets an empty state; nothing here fabricates a row.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeMandateSettings, findSettings, findWalletUtxo, lovelaceOf, paymentKeyHash } from "../../off-chain/src/mandate/index.js";
import type { ChainSnapshot, DemoLog, PolicySnapshot } from "../../off-chain/src/demo/scenario.js";
import type { Deployment } from "../../off-chain/src/demo/deploy.js";
import { KOIOS_PREPROD_URL } from "../../off-chain/src/preprod.js";
import { BlockfrostProvider, type IFetcher, KoiosProvider, YaciProvider } from "../../off-chain/src/providers.js";

export type { Beat, ChainSnapshot, DemoLog, PolicySnapshot } from "../../off-chain/src/demo/scenario.js";

export type NetworkKey = "preprod" | "preprod-eval" | "devnet";
export const NETWORKS: NetworkKey[] = ["preprod", "preprod-eval", "devnet"];

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = join(here, "..", "..");

export const PATHS = {
  preprodRecord: join(REPO, "off-chain/deployments/preprod.json"),
  preprodLog: join(REPO, "docs/preprod-demo-log.json"),
  evalLog: join(REPO, "docs/preprod-eval-demo-log.json"),
  devnetRecord: join(REPO, "off-chain/.demo/devnet-deployment.json"),
  devnetLog: join(REPO, "off-chain/.demo/devnet-demo-log.json"),
};

export type Config = {
  provider: "koios" | "blockfrost";
  koiosApiKey?: string;
  blockfrostProjectId?: string;
  yaciIndexerUrl: string;
  defaultNetwork?: NetworkKey;
};

export type Tip = { epoch: number; block: number; slot: number; time: number };

/** Who a payment key hash belongs to, as named by the deployment or the run's log. */
export type Party = { role: string; address: string };

export type Source = {
  /** live = read from the chain for this request; recorded = from a run's log; none = nothing to show. */
  kind: "live" | "recorded" | "none";
  provider: string;
  tip?: Tip;
  readAt: string;
  recordedAt?: string;
  errors: string[];
};

export type MandateView = {
  live: boolean;
  /** When the state was read (chain time for recorded snapshots). */
  at: string;
  walletLovelace: string;
  current: PolicySnapshot;
  next: PolicySnapshot | null;
  nextApply: number | null;
  /** The policy the mandate was launched with (struck through on the cheque once amended). */
  initial: PolicySnapshot | null;
};

export type Ids = {
  walletAddress: string;
  walletHash?: string;
  ruleHash: string;
  settingsPolicy: string;
  guardHash: string;
  applyDelayMs?: number;
};

export type View = {
  network: NetworkKey;
  available: Record<NetworkKey, { has: boolean; hint: string }>;
  source: Source;
  ids: Ids | null;
  mandate: MandateView | null;
  parties: Record<string, Party>;
  log: DemoLog | null;
  /** preprod only: confirmations Koios reports per recorded tx hash (null = not found). */
  confirmations: Record<string, number | null>;
  /** On-chain deployment steps (preprod: from the record, with explorer links). */
  deploySteps: { step: string; tx: string }[];
  explorer: "preprod" | null;
};

const readJson = <T>(path: string): T | null => (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null);

/** KEY=value lines (comments and blanks skipped, optional quotes stripped). */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const blockfrost = env.BLOCKFROST_PROJECT_ID?.trim() || undefined;
  const provider = env.MANDATE_PROVIDER?.trim() === "blockfrost" || (blockfrost && !env.MANDATE_PROVIDER) ? "blockfrost" : "koios";
  const net = env.MANDATE_NETWORK?.trim();
  return {
    provider,
    koiosApiKey: env.KOIOS_API_KEY?.trim() || undefined,
    blockfrostProjectId: blockfrost,
    yaciIndexerUrl: env.YACI_INDEXER_URL?.trim() || "http://localhost:8080/api/v1/",
    defaultNetwork: NETWORKS.includes(net as NetworkKey) ? (net as NetworkKey) : undefined,
  };
}

/** Which networks have something to show, and a one-line reason when not. */
export function availability(): View["available"] {
  return {
    preprod: existsSync(PATHS.preprodRecord)
      ? { has: true, hint: "live from preprod" }
      : { has: false, hint: "not deployed yet: `just deploy-preprod` needs a funded deployer key" },
    "preprod-eval": existsSync(PATHS.evalLog)
      ? { has: true, hint: "recorded: preprod's evaluator, nothing submitted" }
      : { has: false, hint: "no evaluator run: `just demo --preprod-eval`" },
    devnet: existsSync(PATHS.devnetLog)
      ? { has: true, hint: "recorded: local Yaci devnet run" }
      : { has: false, hint: "no devnet run on this machine: `just demo`" },
  };
}

export function defaultNetwork(config: Config): NetworkKey {
  if (config.defaultNetwork) return config.defaultNetwork;
  const a = availability();
  return NETWORKS.find((n) => a[n].has) ?? "preprod";
}

function preprodProvider(config: Config): { fetcher: IFetcher; name: string } {
  if (config.provider === "blockfrost") {
    if (!config.blockfrostProjectId) throw new Error("MANDATE_PROVIDER=blockfrost but BLOCKFROST_PROJECT_ID is empty");
    return { fetcher: new BlockfrostProvider(config.blockfrostProjectId), name: "Blockfrost" };
  }
  // The network-name form: given a URL, Mesh sends `Authorization: Bearer undefined`.
  return config.koiosApiKey
    ? { fetcher: new KoiosProvider("preprod", config.koiosApiKey), name: "Koios (API key)" }
    : { fetcher: new KoiosProvider("preprod"), name: "Koios (keyless)" };
}

const koiosHeaders = (config: Config): Record<string, string> => ({
  accept: "application/json",
  "content-type": "application/json",
  ...(config.koiosApiKey ? { authorization: `Bearer ${config.koiosApiKey}` } : {}),
});

async function preprodTip(config: Config): Promise<Tip> {
  const res = await fetch(`${KOIOS_PREPROD_URL}/tip`, { headers: koiosHeaders(config), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Koios /tip: HTTP ${res.status}`);
  const [t] = (await res.json()) as { epoch_no: number; block_height: number; abs_slot: number; block_time: number }[];
  if (!t) throw new Error("Koios /tip returned no rows");
  return { epoch: t.epoch_no, block: t.block_height, slot: t.abs_slot, time: t.block_time * 1000 };
}

/** Confirmations per tx hash from Koios /tx_status (null = unknown to the chain). */
export async function preprodConfirmations(config: Config, hashes: string[]): Promise<Record<string, number | null>> {
  if (hashes.length === 0) return {};
  const res = await fetch(`${KOIOS_PREPROD_URL}/tx_status`, {
    method: "POST",
    headers: koiosHeaders(config),
    body: JSON.stringify({ _tx_hashes: hashes }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Koios /tx_status: HTTP ${res.status}`);
  const rows = (await res.json()) as { tx_hash: string; num_confirmations: number | null }[];
  const out: Record<string, number | null> = Object.fromEntries(hashes.map((h) => [h, null]));
  for (const r of rows) out[r.tx_hash] = r.num_confirmations ?? null;
  return out;
}

async function yaciTip(indexer: string): Promise<Tip> {
  const res = await fetch(`${indexer.replace(/\/?$/, "/")}blocks/latest`, { signal: AbortSignal.timeout(3_000) });
  if (!res.ok) throw new Error(`Yaci blocks/latest: HTTP ${res.status}`);
  const b = (await res.json()) as { epoch: number; height: number; slot: number; time: number };
  return { epoch: b.epoch, block: b.height, slot: b.slot, time: b.time * 1000 };
}

/** Read the mandate from a chain: the wallet UTxO's lovelace and the decoded Mandate Settings datum. */
export async function readMandate(fetcher: IFetcher, record: Deployment): Promise<Omit<MandateView, "live" | "at" | "initial">> {
  const provider = fetcher as Parameters<typeof findSettings>[0];
  const settings = await findSettings(provider, {
    policyId: record.mandateSettings.policyId,
    address: record.mandateSettings.address,
  } as Parameters<typeof findSettings>[1]);
  if (!settings?.output.plutusData) throw new Error(`Mandate Settings NFT ${record.mandateSettings.policyId} not found at its address`);
  const wallet = await findWalletUtxo(provider, {
    hash: record.wallet.hash,
    tokenName: record.wallet.tokenName,
    address: record.wallet.address,
  } as Parameters<typeof findWalletUtxo>[1]);
  if (!wallet) throw new Error(`wallet NFT ${record.wallet.hash} not found at ${record.wallet.address}`);
  const v = decodeMandateSettings(settings.output.plutusData);
  const policy = (p: typeof v.current): PolicySnapshot => ({
    capLovelace: p.maxLovelacePerPayment.toString(),
    recipientKeyHashes: p.recipientKeyHashes,
    expiresAt: p.expiresAt.toString(),
  });
  return {
    walletLovelace: lovelaceOf(wallet).toString(),
    current: policy(v.current),
    next: v.next ? policy(v.next) : null,
    nextApply: v.nextApply,
  };
}

function initialFromRecord(record: Deployment): PolicySnapshot {
  return {
    capLovelace: record.initialPolicy.maxLovelacePerPayment,
    recipientKeyHashes: record.initialPolicy.allowedRecipients.map(paymentKeyHash),
    expiresAt: record.initialPolicy.expiresAt,
  };
}

function idsFromRecord(record: Deployment): Ids {
  return {
    walletAddress: record.wallet.address,
    walletHash: record.wallet.hash,
    ruleHash: record.wallet.ruleHash,
    settingsPolicy: record.mandateSettings.policyId,
    guardHash: record.guard.hash,
    applyDelayMs: Number(record.mandateSettings.params.applyDelay),
  };
}

function idsFromLog(log: DemoLog): Ids {
  return {
    walletAddress: log.deployment.wallet,
    ruleHash: log.deployment.ruleHash,
    settingsPolicy: log.deployment.mandateSettingsPolicy,
    guardHash: log.deployment.guardHash,
  };
}

/** Key hash → named party, from the deployment's roles and the run's merchant/attacker. */
function partiesOf(record: Deployment | null, log: DemoLog | null): Record<string, Party> {
  const out: Record<string, Party> = {};
  const add = (role: string, address: string | undefined) => {
    if (!address) return;
    try {
      out[paymentKeyHash(address)] ??= { role, address };
    } catch {
      // a script or malformed address has no payment key hash: nothing to label
    }
  };
  if (record) for (const [role, address] of Object.entries(record.roles)) add(role, address);
  if (log) {
    add("merchant", log.deployment.merchant);
    add("attacker", log.deployment.attacker);
  }
  return out;
}

function snapshotView(s: ChainSnapshot, initial: PolicySnapshot | null): MandateView {
  return { live: false, at: s.at, walletLovelace: s.walletLovelace, current: s.current, next: s.next, nextApply: s.nextApply, initial };
}

/** Assemble everything one page shows for one network. */
export async function loadView(network: NetworkKey, config: Config): Promise<View> {
  const available = availability();
  const readAt = new Date().toISOString();
  const errors: string[] = [];
  const base = { network, available, parties: {}, confirmations: {}, deploySteps: [] as View["deploySteps"] };

  if (network === "preprod") {
    const record = readJson<Deployment>(PATHS.preprodRecord);
    const log = readJson<DemoLog>(PATHS.preprodLog);
    const { fetcher, name } = preprodProvider(config);
    let tip: Tip | undefined;
    try {
      tip = await preprodTip(config);
    } catch (e) {
      errors.push(`preprod tip: ${(e as Error).message}`);
    }
    if (!record) {
      return { ...base, source: { kind: "none", provider: name, tip, readAt, errors }, ids: null, mandate: null, log: null, explorer: "preprod" };
    }
    let mandate: MandateView | null = null;
    try {
      mandate = { ...(await readMandate(fetcher, record)), live: true, at: tip ? new Date(tip.time).toISOString() : readAt, initial: initialFromRecord(record) };
    } catch (e) {
      errors.push(`mandate read: ${(e as Error).message}`);
      if (log?.snapshots) mandate = snapshotView(log.snapshots.end, initialFromRecord(record));
    }
    const hashes = [
      ...record.steps.map((s) => s.tx),
      ...(log?.beats.flatMap((b) => (b.tx ? [b.tx] : [])) ?? []),
    ];
    let confirmations: View["confirmations"] = {};
    try {
      confirmations = await preprodConfirmations(config, hashes);
    } catch (e) {
      errors.push(`confirmations: ${(e as Error).message}`);
    }
    return {
      ...base,
      source: { kind: mandate?.live ? "live" : "recorded", provider: name, tip, readAt, recordedAt: log?.startedAt, errors },
      ids: idsFromRecord(record),
      mandate,
      parties: partiesOf(record, log),
      log,
      confirmations,
      deploySteps: record.steps.map((s) => ({ step: s.step, tx: s.tx })),
      explorer: "preprod",
    };
  }

  if (network === "preprod-eval") {
    const log = readJson<DemoLog>(PATHS.evalLog);
    if (!log) return { ...base, source: { kind: "none", provider: "preprod evaluator (Koios)", readAt, errors }, ids: null, mandate: null, log: null, explorer: null };
    return {
      ...base,
      source: { kind: "recorded", provider: "preprod evaluator via Koios, in-memory ledger", readAt, recordedAt: log.startedAt, errors },
      ids: idsFromLog(log),
      mandate: log.snapshots ? snapshotView(log.snapshots.end, log.snapshots.start.current) : null,
      parties: partiesOf(null, log),
      log,
      explorer: null,
    };
  }

  // devnet
  const log = readJson<DemoLog>(PATHS.devnetLog);
  const record = readJson<Deployment>(PATHS.devnetRecord);
  // The live read only applies to the devnet that produced this log (same wallet).
  const sameRun = record && log && record.wallet.address === log.deployment.wallet;
  let mandate: MandateView | null = log?.snapshots ? snapshotView(log.snapshots.end, log.snapshots.start.current) : null;
  let tip: Tip | undefined;
  let kind: Source["kind"] = log ? "recorded" : "none";
  if (record && sameRun) {
    try {
      tip = await yaciTip(config.yaciIndexerUrl);
      const fetcher = new YaciProvider(config.yaciIndexerUrl);
      mandate = { ...(await readMandate(fetcher, record)), live: true, at: new Date(tip.time).toISOString(), initial: initialFromRecord(record) };
      kind = "live";
    } catch {
      // the throwaway devnet is gone: the recorded end-of-run snapshot stands
    }
  }
  return {
    ...base,
    source: { kind, provider: kind === "live" ? `Yaci devnet ${config.yaciIndexerUrl}` : "local Yaci devnet run", tip, readAt, recordedAt: log?.startedAt, errors },
    ids: record && sameRun ? idsFromRecord(record) : log ? idsFromLog(log) : null,
    mandate,
    parties: partiesOf(sameRun ? record : null, log),
    log,
    explorer: null,
  };
}
