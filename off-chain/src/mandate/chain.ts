// Chain plumbing shared by every Mandate module: the provider shape, the
// bundled blueprint lookup, chain time and confirmation waits, and the slot
// clock of a local Yaci devnet.

import {
  type BuiltTx,
  cst,
  customNetwork,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  type NetworkInput,
  type PartEntry,
  TxBuilder,
  type TxWallet,
} from "@meshsdk/core";
import { bundledBlueprint } from "../blueprint.generated.js";

/** What every Mandate builder needs from a provider: reads and submits. */
export type Provider = IFetcher & ISubmitter;

/** A CIP-57 Plutus blueprint (`blueprint/plutus.json`), as bundled at build time. */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** Whether `just build` bundled a blueprint into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The compiled code of a validator in the bundled blueprint, matched on its
 * `<validator>.<purpose>` suffix (Aiken prefixes titles with the module name).
 */
export function bundledValidator(suffix: string): string {
  const blueprint = bundledBlueprint;
  if (!blueprint) throw new Error("No blueprint bundled: run `just build` first");
  const v = blueprint.validators.find(
    (x) => x.title === suffix || x.title.endsWith(`.${suffix}`),
  );
  if (!v) {
    const known = blueprint.validators.map((x) => x.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in the blueprint. Available: ${known}`);
  }
  return v.compiledCode;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POSIX ms of the latest block: the chain's own clock. */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}

/** Wait until `txHash` is indexed (and, if given, has an output at `address`). */
export async function waitForTx(
  provider: IFetcher,
  txHash: string,
  address?: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(1500);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/** Wait until the chain's latest block reaches `time` (POSIX ms). */
export async function waitUntil(provider: IFetcher, time: number, timeoutMs = 600_000): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(1500);
  }
}

/**
 * A local devnet's network description: its own slot clock (it restarts with
 * a new genesis), from the indexer's `/genesis` when served (else 1 s slots)
 * and the latest block's time and slot.
 */
export async function devnetNetwork(provider: IFetcher): Promise<NetworkInput> {
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // Yaci Store serves no genesis endpoint: keep 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

const REDEEMER_TAGS = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"] as const;

/**
 * An evaluator that runs nothing: every redeemer gets the same fixed budget,
 * so the transaction reaches the node unevaluated and the ledger runs the
 * scripts itself.
 */
export function fixedBudgetEvaluator(budget = { mem: 3_000_000, steps: 1_000_000_000 }): IEvaluator {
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
 * Build a transaction paid by `payer`. `evaluate: false` skips the local
 * script evaluation, so a violating transaction can be handed to the node and
 * refused by the ledger itself.
 */
export async function buildTx(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  parts: PartEntry[];
  evaluate?: boolean;
}): Promise<BuiltTx> {
  const builder = new TxBuilder({
    network: o.network,
    provider: o.provider,
    ...(o.evaluate === false ? { evaluator: fixedBudgetEvaluator() } : {}),
  });
  return builder.build(o.parts, { payer: o.payer });
}
