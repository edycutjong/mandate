// The critic never trusts what the planner says a transaction does: it decodes
// the exact bytes the agent would sign and resolves every spent and referenced
// input from the chain. `TxView` is that decoded transaction, reduced to the
// fields the settings_bound_limit rule reads.

import { type Asset, cst, timeAt, type NetworkInput, type UTxO } from "@meshsdk/core";

/** An output (or a resolved input's output): address, value, inline datum. */
export type ViewOutput = {
  /** `txHash#index` of the input this output was resolved from (inputs only). */
  ref?: string;
  address: string;
  /** Lovelace and native assets (unit = policy id + asset name, hex). */
  amount: Asset[];
  /** Inline datum CBOR, when the output carries one. */
  datum?: string;
};

export type TxView = {
  /** Spent inputs, resolved. */
  inputs: ViewOutput[];
  /** Reference inputs, resolved. */
  referenceInputs: ViewOutput[];
  outputs: ViewOutput[];
  fee: bigint;
  /**
   * The latest POSIX ms the validity range permits, or null when it has no
   * upper bound. On chain the upper bound is the start of the `ttl` slot,
   * exclusive, so this is `timeAt(ttl) - 1`.
   */
  latestValidTime: number | null;
  /** Proposal procedures, a treasury donation or a deposit-taking certificate (I5). */
  hiddenOutflow: boolean;
};

/** Resolves an input reference to the output it spends (or references). */
export type InputResolver = (txHash: string, index: number) => Promise<ViewOutput>;

/** Certificate kinds (Conway CDDL) that lock a deposit taken from the tx balance. */
const DEPOSIT_CERTS = new Set([
  0, // stake_registration
  3, // pool_registration
  7, // reg_cert
  11, // stake_reg_deleg_cert
  12, // vote_reg_deleg_cert
  13, // stake_vote_reg_deleg_cert
  16, // reg_drep_cert
]);

/** An output's value as Mesh assets. */
function valueToAssets(value: ReturnType<cst.Serialization.TransactionOutput["amount"]>): Asset[] {
  const assets: Asset[] = [{ unit: "lovelace", quantity: value.coin().toString() }];
  for (const [unit, quantity] of value.multiasset() ?? new Map()) {
    assets.push({ unit: String(unit), quantity: quantity.toString() });
  }
  return assets;
}

/** A UTxO from a provider as a view output. */
export function viewOfUtxo(u: UTxO): ViewOutput {
  return { address: u.output.address, amount: u.output.amount, datum: u.output.plutusData ?? undefined };
}

/** Resolve inputs through any Mesh fetcher (Yaci Store, Koios, Blockfrost). */
export function providerResolver(fetcher: {
  fetchUTxOs(hash: string, index?: number): Promise<UTxO[]>;
}): InputResolver {
  return async (txHash, index) => {
    const found = (await fetcher.fetchUTxOs(txHash, index)).find((u) => u.input.outputIndex === index);
    if (!found) throw new Error(`input ${txHash}#${index} could not be resolved (spent or not indexed)`);
    return viewOfUtxo(found);
  };
}

/** Decode a transaction (CBOR hex) into the fields the rule reads. */
export async function decodeTx(
  txCbor: string,
  resolve: InputResolver,
  network: NetworkInput,
): Promise<TxView> {
  const tx = cst.deserializeTx(txCbor);
  const body = tx.body();
  // The script context lists inputs sorted by (tx hash, index), as the ledger does.
  const resolveAll = async (refs: readonly cst.Serialization.TransactionInput[]) => {
    const keyed = refs.map((i) => ({ hash: String(i.transactionId()), index: Number(i.index()) }));
    keyed.sort((a, b) => (a.hash === b.hash ? a.index - b.index : a.hash < b.hash ? -1 : 1));
    return Promise.all(
      keyed.map(async ({ hash, index }) => ({ ...(await resolve(hash, index)), ref: `${hash}#${index}` })),
    );
  };
  const inputs = await resolveAll(body.inputs().values());
  const referenceInputs = await resolveAll(body.referenceInputs()?.values() ?? []);
  const outputs = body.outputs().map((o) => {
    const datum = o.datum();
    const inline = datum?.asInlineData();
    return {
      address: o.address().toBech32(),
      amount: valueToAssets(o.amount()),
      ...(inline ? { datum: inline.toCbor() } : {}),
    } as ViewOutput;
  });
  const ttl = body.ttl();
  const certs = body.certs()?.values() ?? [];
  const hiddenOutflow =
    (body.proposalProcedures()?.size() ?? 0) > 0 ||
    (body.donation() ?? 0n) > 0n ||
    certs.some((c) => DEPOSIT_CERTS.has(Number(c.kind())));
  return {
    inputs,
    referenceInputs,
    outputs,
    fee: body.fee(),
    latestValidTime: ttl === undefined ? null : timeAt(network, Number(ttl)) - 1,
    hiddenOutflow,
  };
}
