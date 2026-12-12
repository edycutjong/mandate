// Offline unit tests of the evaluation ledger behind `just demo --preprod-eval`
// (src/demo/shadow.ts): every ledger check it claims refuses for its own
// reason. The evaluator and the clock are stubbed here; the live run uses
// preprod's (Ogmios via Koios). No network access.

import { createHash } from "node:crypto";
import {
  cst,
  DEFAULT_PROTOCOL_PARAMETERS,
  type IFetcher,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
  serializeRewardAddress,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";
import { mandateRuleScript, paymentKeyHash } from "../mandate/index.js";
import { EvaluationLedger, EvaluationRefusal, evaluationVerdict, type OgmiosUtxoFull } from "./shadow.js";

const params = DEFAULT_PROTOCOL_PARAMETERS;
const upstream = { fetchProtocolParameters: async () => params } as unknown as IFetcher;
const ADA = 1_000_000n;
const TIP_SLOT = 1_000_000;

type Eval = { budgets: { purpose: string; index: number; memory: number; cpu: number }[]; failures: { purpose: string; index: number; traces: string[]; error: string }[] };
const passing = async (): Promise<Eval> => ({ budgets: [], failures: [] });

async function wallet() {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const w = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await w.init();
  return { w, address: await w.getChangeAddress() };
}

function ledgerWith(evaluate: (tx: string, u: OgmiosUtxoFull[]) => Promise<Eval> = passing) {
  return new EvaluationLedger(upstream, { evaluate, tip: async () => ({ slot: TIP_SLOT }) });
}

/** A key-to-key payment of 5 ADA from the ledger's seeded UTxO of `from`. */
async function payment(
  ledger: EvaluationLedger,
  from: { address: string },
  to: string,
  o: { claimLovelace?: bigint; fee?: string; ttl?: number } = {},
) {
  const [u] = await ledger.fetchAddressUTxOs(from.address);
  const claimed = [{ unit: "lovelace", quantity: String(o.claimLovelace ?? BigInt(u!.output.amount[0]!.quantity)) }];
  const b = new MeshTxBuilder({ params, fetcher: ledger as unknown as IFetcher })
    .txIn(u!.input.txHash, u!.input.outputIndex, claimed, from.address)
    .txOut(to, [{ unit: "lovelace", quantity: String(5n * ADA) }])
    .changeAddress(from.address);
  if (o.fee) b.setFee(o.fee);
  if (o.ttl !== undefined) b.invalidHereafter(o.ttl);
  return b.complete();
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EvaluationRefusal);
    return (e as EvaluationRefusal).message;
  }
  throw new Error("the evaluation ledger accepted the transaction");
};

describe("evaluation ledger (preprod-eval)", () => {
  let alice: Awaited<ReturnType<typeof wallet>>;
  let bob: Awaited<ReturnType<typeof wallet>>;
  beforeAll(async () => {
    alice = await wallet();
    bob = await wallet();
  });

  it("applies a valid signed payment: input spent, outputs added, every touched UTxO handed to the evaluator", async () => {
    const seen: OgmiosUtxoFull[][] = [];
    const ledger = ledgerWith(async (_tx, u) => (seen.push(u), passing()));
    ledger.seed(alice.address, 20n * ADA, "alice");
    const [input] = await ledger.fetchAddressUTxOs(alice.address);
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    const hash = await ledger.submitTx(signed);
    expect(seen[0]!.map((u) => `${u.transaction.id}#${u.index}`)).toEqual([`${input!.input.txHash}#0`]);
    expect(seen[0]![0]!.value.ada!.lovelace).toBe(20_000_000);
    expect(await ledger.fetchUTxOs(input!.input.txHash)).toEqual([]);
    expect((await ledger.fetchAddressUTxOs(bob.address)).map((u) => u.input.txHash)).toEqual([hash]);
    expect(ledger.applied.map((a) => a.hash)).toEqual([hash]);
  });

  it("refuses a replay: the input is already spent", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    await ledger.submitTx(signed);
    expect(await refusal(ledger.submitTx(signed))).toMatch(/unknown or spent input/);
  });

  it("refuses an unsigned transaction and one signed by the wrong key", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const unsigned = await payment(ledger, alice, bob.address);
    expect(await refusal(ledger.submitTx(unsigned))).toMatch(new RegExp(`missing a witness for key ${paymentKeyHash(alice.address)}`));
    expect(await refusal(ledger.submitTx(await bob.w.signTx(unsigned)))).toMatch(/missing a witness for key/);
  });

  it("refuses a witness whose signature is over another body", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signedOther = cst.Transaction.fromCbor(cst.TxCBOR(await alice.w.signTx(await payment(ledger, alice, alice.address))));
    const target = cst.Transaction.fromCbor(cst.TxCBOR(await payment(ledger, alice, bob.address)));
    target.setWitnessSet(signedOther.witnessSet());
    expect(await refusal(ledger.submitTx(target.toCbor()))).toMatch(/invalid vkey witness signature/);
  });

  it("refuses a transaction that does not conserve value", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    // The input the transaction was balanced against now holds 25 ADA in the ledger: 5 ADA are unaccounted for.
    const [u] = await ledger.fetchAddressUTxOs(alice.address);
    u!.output.amount = [{ unit: "lovelace", quantity: String(25n * ADA) }];
    expect(await refusal(ledger.submitTx(signed))).toMatch(/value not conserved: lovelace \+5000000/);
  });

  it("refuses a fee under the minimum for the size (value still conserved)", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const tx = cst.Transaction.fromCbor(cst.TxCBOR(await payment(ledger, alice, bob.address)));
    const body = tx.body();
    const outputs = body.outputs();
    const change = outputs[outputs.length - 1]!;
    const value = change.amount();
    value.setCoin(value.coin() + body.fee() - 100n);
    outputs[outputs.length - 1] = new cst.TransactionOutput(change.address(), value);
    body.setOutputs(outputs);
    body.setFee(100n);
    tx.setBody(body);
    const signed = await alice.w.signTx(tx.toCbor());
    expect(await refusal(ledger.submitTx(signed))).toMatch(/fee 100 below the minimum/);
  });

  it("refuses a transaction past its validity range at the current slot", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address, { ttl: TIP_SLOT }));
    expect(await refusal(ledger.submitTx(signed))).toMatch(new RegExp(`expired at slot ${TIP_SLOT}`));
  });

  it("refuses on an evaluator script failure, naming the failing script, and applies nothing", async () => {
    const failure = { purpose: "spend", index: 0, traces: ["a trace"], error: "boom" };
    const ledger = ledgerWith(async () => ({ budgets: [], failures: [failure] }));
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    let caught: unknown;
    await ledger.submitTx(signed).catch((e) => (caught = e));
    const v = evaluationVerdict(caught);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`spend[0] script ${paymentKeyHash(alice.address)} (input ${(await ledger.fetchAddressUTxOs(alice.address))[0]!.input.txHash}#0)`]);
    expect(ledger.applied).toEqual([]);
  });

  describe("a script withdrawal (the rule, withdraw-0)", () => {
    const hex28 = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 56);
    const rule = mandateRuleScript({ walletHash: hex28("w"), walletTokenName: hex28("t"), settingsPolicy: hex28("p"), settingsTokenName: "" });
    const rewardAddress = serializeRewardAddress(resolveScriptHash(rule.code, "V3"), true, 0);

    async function withdrawal(ledger: EvaluationLedger) {
      const [u] = await ledger.fetchAddressUTxOs(alice.address);
      const amount = u!.output.amount;
      const unsigned = await new MeshTxBuilder({ params })
        .txIn(u!.input.txHash, u!.input.outputIndex, amount, alice.address)
        .withdrawalPlutusScriptV3()
        .withdrawal(rewardAddress, "0")
        .withdrawalScript(rule.code)
        .withdrawalRedeemerValue("")
        .txInCollateral(u!.input.txHash, u!.input.outputIndex, amount, alice.address)
        .requiredSignerHash(paymentKeyHash(alice.address))
        .changeAddress(alice.address)
        .complete();
      const declared = cst.deserializeTx(unsigned).witnessSet().redeemers()!.values()[0]!.exUnits();
      return { signed: await alice.w.signTx(unsigned), mem: Number(declared.mem()), steps: Number(declared.steps()) };
    }

    it("refuses a redeemer whose declared budget is below what the evaluator measured", async () => {
      let measured = { memory: 0, cpu: 0 };
      const ledger = ledgerWith(async () => ({ budgets: [{ purpose: "withdraw", index: 0, ...measured }], failures: [] }));
      ledger.seed(alice.address, 20n * ADA, "alice");
      const { signed, mem, steps } = await withdrawal(ledger);
      measured = { memory: mem + 1, cpu: steps };
      expect(await refusal(ledger.submitTx(signed))).toMatch(/withdraw\[0\] declares .* but preprod measured/);
    });

    it("refuses a withdrawal from an unregistered reward account, applies it once registered", async () => {
      const ledger = ledgerWith(async () => ({ budgets: [{ purpose: "withdraw", index: 0, memory: 1, cpu: 1 }], failures: [] }));
      ledger.seed(alice.address, 20n * ADA, "alice");
      const { signed } = await withdrawal(ledger);
      expect(await refusal(ledger.submitTx(signed))).toMatch(/withdrawal from unregistered reward account/);
      ledger.registered.add(rewardAddress);
      await expect(ledger.submitTx(signed)).resolves.toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
