// Where the demo runs: a local Yaci devnet (default; fresh keys every run,
// funded by the devnet faucet, never written anywhere) or Cardano PREPROD
// (Koios keyless, role keys from ~/.config/cardano/). Both expose the same
// shape, including `evaluate`: the node-side script evaluator (Ogmios
// `evaluateTransaction`), the arbiter the Critic is checked against.

import { type IFetcher, MeshWallet, type NetworkInput, type UTxO, YaciProvider } from "@meshsdk/core";
import {
  chainTime,
  devnetNetwork,
  explainRejection,
  type LedgerVerdict,
  ledgerVerdict,
  type NodeScriptFailure,
  nodeEvaluation,
  paymentKeyHash,
  type Provider,
} from "../mandate/index.js";
import { EvaluationLedger, evaluationVerdict } from "./shadow.js";
import { createPreprodProvider, ensureRoleKey, KOIOS_PREPROD_URL, koiosTip, roleAddress, roleWallet } from "../preprod.js";

export type Actor = { name: string; w: MeshWallet; address: string; key: string };

export type DemoNet = {
  /** `preprod-eval`: preprod's evaluator + an in-memory ledger, nothing submitted (demo/shadow.ts). */
  kind: "devnet" | "preprod" | "preprod-eval";
  provider: Provider & IFetcher & { submitTx(tx: string): Promise<string> };
  network: NetworkInput;
  networkId: 0;
  owner: Actor;
  guardian: Actor;
  agent: Actor;
  /** The allow-listed payee (receives only). */
  merchant: string;
  /** The address the drain memo names (never allow-listed, never funded). */
  attacker: string;
  /** POSIX ms of the latest block. */
  now(): Promise<number>;
  /** Every failing script with its traces, from the node-side evaluator ([] = all pass). */
  evaluate(signedTx: string): Promise<NodeScriptFailure[]>;
  /** Wait until a transaction is on chain (and, if given, pays `address`). */
  confirm(txHash: string, address?: string): Promise<void>;
  explorer(txHash: string): string | null;
  /** What a refused submission said: the failing scripts it names. */
  verdict(err: unknown): LedgerVerdict;
  /** Demo parameters: Settings apply delay and mandate lifetime. */
  applyDelayMs: number;
  mandateLifetimeMs: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function confirmLoop(fetcher: IFetcher, txHash: string, address: string | undefined, pollMs: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const outs: UTxO[] = await fetcher.fetchUTxOs(txHash);
      if (outs.length > 0 && (address === undefined || (await fetcher.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))) {
        return;
      }
    } catch {
      // not indexed yet
    }
    await sleep(pollMs);
  }
  throw new Error(`tx ${txHash} was not confirmed within ${timeoutMs / 1000} s`);
}

/** A local Yaci devnet: fresh keys, funded from the devnet faucet. */
export async function devnet(indexerUrl: string, adminUrl: string): Promise<DemoNet> {
  const provider = new YaciProvider(indexerUrl, adminUrl);
  const actor = async (name: string, topups: string[]): Promise<Actor> => {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await w.init();
    const address = await w.getChangeAddress();
    for (const ada of topups) await provider.addressTopup(address, ada);
    return { name, w, address, key: paymentKeyHash(address) };
  };
  const owner = await actor("owner", ["500", "20"]);
  const guardian = await actor("guardian", ["50", "20"]);
  const agent = await actor("agent", ["100", "20"]);
  const merchant = (await actor("merchant", [])).address;
  const attacker = (await actor("attacker", [])).address;
  for (const a of [owner, guardian, agent]) {
    for (let i = 0; (await provider.fetchAddressUTxOs(a.address)).length < 2; i++) {
      if (i > 60) throw new Error("the devnet faucet did not fund the demo keys");
      await sleep(1000);
    }
  }
  return {
    kind: "devnet",
    provider,
    network: await devnetNetwork(provider),
    networkId: 0,
    owner,
    guardian,
    agent,
    merchant,
    attacker,
    now: () => chainTime(provider),
    evaluate: (tx) => nodeEvaluation(provider, tx),
    confirm: (h, a) => confirmLoop(provider, h, a, 1500, 180_000),
    explorer: () => null,
    verdict: (err) => ledgerVerdict(explainRejection(err)),
    applyDelayMs: 10_000,
    mandateLifetimeMs: 24 * 3600 * 1000,
  };
}

/**
 * An output Ogmios should treat as unspent during evaluation only
 * (`additionalUtxo`): it lets a transaction be evaluated against the live
 * network's protocol parameters and cost models without existing on chain.
 */
export type OgmiosUtxo = {
  transaction: { id: string };
  index: number;
  address: string;
  value: { ada: { lovelace: number } };
};

type OgmiosResponse = {
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: { validator?: { index?: number; purpose?: string }; error?: { message?: string; data?: { validationError?: string; traces?: string[] } } }[];
  };
};

/**
 * Ogmios `evaluateTransaction` through Koios (keyless). Script failures
 * (code 3010) come back as one entry per failing script, with its traces.
 * Mesh's KoiosProvider.evaluateTx returns execution budgets for a passing
 * transaction and throws an HTTP error for a failing one, without the
 * per-script traces; this reads the JSON-RPC `error` body for them.
 */
export async function koiosEvaluate(
  tx: string,
  baseUrl = KOIOS_PREPROD_URL,
  additionalUtxo?: OgmiosUtxo[],
): Promise<NodeScriptFailure[]> {
  const params = { transaction: { cbor: tx }, ...(additionalUtxo ? { additionalUtxo } : {}) };
  const res = await fetch(`${baseUrl}/ogmios`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "evaluateTransaction", params }),
    signal: AbortSignal.timeout(30_000),
  });
  // Koios answers a JSON-RPC error (including script failures) with HTTP 400.
  const text = await res.text();
  let body: OgmiosResponse;
  try {
    body = JSON.parse(text) as OgmiosResponse;
  } catch {
    throw new Error(`Koios /ogmios: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  if (!body.error) {
    // A pass is a JSON-RPC result: the list of each evaluated script's budget
    // (empty when the transaction runs no script). Any other shape is an
    // unknown answer, never read as "no script fails".
    if (Array.isArray(body.result)) return [];
    throw new Error(`Koios /ogmios: no error and no evaluation result: ${text.slice(0, 300)}`);
  }
  if (body.error.code !== 3010 || !Array.isArray(body.error.data)) {
    throw new Error(`Ogmios evaluateTransaction refused the transaction itself: ${JSON.stringify(body.error).slice(0, 600)}`);
  }
  return body.error.data.map((f) => ({
    purpose: f.validator?.purpose ?? "?",
    index: f.validator?.index ?? -1,
    traces: f.error?.data?.traces ?? [],
    error: (f.error?.data?.validationError ?? f.error?.message ?? "").split("\n")[0] ?? "",
  }));
}

/** Cardano PREPROD: Koios keyless (or Blockfrost when configured), role keys from ~/.config/cardano/. */
export async function preprod(): Promise<DemoNet> {
  const { provider } = createPreprodProvider();
  const actor = async (name: "owner" | "guardian" | "agent"): Promise<Actor> => {
    const w = await roleWallet(name, provider);
    const address = roleAddress(name) ?? (await w.getChangeAddress());
    return { name, w, address, key: paymentKeyHash(address) };
  };
  return {
    kind: "preprod",
    provider: provider as DemoNet["provider"],
    network: "preprod",
    networkId: 0,
    owner: await actor("owner"),
    guardian: await actor("guardian"),
    agent: await actor("agent"),
    merchant: await ensureRoleKey("merchant"),
    attacker: await ensureRoleKey("attacker"),
    now: async () => (await koiosTip()).time * 1000,
    evaluate: (tx) => koiosEvaluate(tx),
    confirm: (h, a) => confirmLoop(provider, h, a, 5000, 420_000),
    explorer: (h) => `https://preprod.cardanoscan.io/transaction/${h}`,
    verdict: (err) => ledgerVerdict(explainRejection(err)),
    applyDelayMs: 60_000,
    mandateLifetimeMs: 30 * 24 * 3600 * 1000,
  };
}

/**
 * Cardano PREPROD's script evaluator over an in-memory ledger (demo/shadow.ts):
 * no tADA, nothing submitted, no transaction on chain afterwards. Fresh role
 * keys every run (never written anywhere), funded with made-up UTxOs.
 */
export async function preprodEval(): Promise<DemoNet> {
  const { provider: koios } = createPreprodProvider();
  const ledger = new EvaluationLedger(koios);
  const actor = async (name: string, ada: number[]): Promise<Actor> => {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const w = new MeshWallet({ networkId: 0, fetcher: ledger as never, submitter: ledger, key: { type: "mnemonic", words } });
    await w.init();
    const address = await w.getChangeAddress();
    ada.forEach((a, i) => ledger.seed(address, BigInt(a) * 1_000_000n, `${name} ${i} ${address}`));
    return { name, w, address, key: paymentKeyHash(address) };
  };
  return {
    kind: "preprod-eval",
    provider: ledger as unknown as DemoNet["provider"],
    network: "preprod",
    networkId: 0,
    owner: await actor("owner", [500, 20]),
    guardian: await actor("guardian", [50, 20]),
    agent: await actor("agent", [100, 20]),
    merchant: (await actor("merchant", [])).address,
    attacker: (await actor("attacker", [])).address,
    now: async () => (await koiosTip()).time * 1000,
    evaluate: async (tx) => (await ledger.evaluate(tx)).failures,
    confirm: async (h, a) => {
      const outs = await ledger.fetchUTxOs(h);
      if (!outs.length || (a !== undefined && !outs.some((u) => u.output.address === a))) {
        throw new Error(`tx ${h} is not in the evaluation ledger${a ? ` with an output at ${a}` : ""}`);
      }
    },
    explorer: () => null,
    verdict: evaluationVerdict,
    applyDelayMs: 60_000,
    mandateLifetimeMs: 30 * 24 * 3600 * 1000,
  };
}
