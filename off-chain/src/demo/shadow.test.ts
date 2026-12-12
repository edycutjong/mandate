// Offline unit tests of the evaluation ledger behind `just demo --preprod-eval`
// (src/demo/shadow.ts): each test makes ONE check refuse, asserting that
// check's own message, plus the Ogmios response parsing. The evaluator, the
// clock and `fetch` are stubbed here; the live run uses preprod's (Ogmios via
// Koios). No network access.

import { createHash } from "node:crypto";
import {
  cst,
  DEFAULT_PROTOCOL_PARAMETERS,
  type IFetcher,
  MeshTxBuilder,
  MeshWallet,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  serializeRewardAddress,
} from "@meshsdk/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mandateRuleScript, paymentKeyHash } from "../mandate/index.js";
import { EvaluationLedger, EvaluationRefusal, evaluationVerdict, ogmiosEvaluate, type OgmiosUtxoFull, toOgmiosUtxo } from "./shadow.js";

const params = DEFAULT_PROTOCOL_PARAMETERS;
const hex28 = (t: string) => createHash("sha256").update(t).digest("hex").slice(0, 56);
const rule = mandateRuleScript({ walletHash: hex28("w"), walletTokenName: hex28("t"), settingsPolicy: hex28("p"), settingsTokenName: "" });
const ruleHash = resolveScriptHash(rule.code, "V3");
const rewardAddress = serializeRewardAddress(ruleHash, true, 0);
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

function ledgerWith(evaluate: (tx: string, u: OgmiosUtxoFull[]) => Promise<Eval> = passing, override: Partial<typeof params> = {}) {
  const up = override === undefined ? upstream : ({ fetchProtocolParameters: async () => ({ ...params, ...override }) } as unknown as IFetcher);
  return new EvaluationLedger(up, { evaluate, tip: async () => ({ slot: TIP_SLOT }) });
}

/** A key-to-key payment of 5 ADA from the ledger's seeded UTxO of `from`. */
async function payment(
  ledger: EvaluationLedger,
  from: { address: string },
  to: string,
  o: { claimLovelace?: bigint; fee?: string; ttl?: number; from?: number; signer?: string } = {},
) {
  const [u] = await ledger.fetchAddressUTxOs(from.address);
  const claimed = [{ unit: "lovelace", quantity: String(o.claimLovelace ?? BigInt(u!.output.amount[0]!.quantity)) }];
  const b = new MeshTxBuilder({ params, fetcher: ledger as unknown as IFetcher })
    .txIn(u!.input.txHash, u!.input.outputIndex, claimed, from.address)
    .txOut(to, [{ unit: "lovelace", quantity: String(5n * ADA) }])
    .changeAddress(from.address);
  if (o.fee) b.setFee(o.fee);
  if (o.ttl !== undefined) b.invalidHereafter(o.ttl);
  if (o.from !== undefined) b.invalidBefore(o.from);
  if (o.signer !== undefined) b.requiredSignerHash(o.signer);
  return b.complete();
}

/**
 * Edit the body of an unsigned transaction (to build what Mesh's builder refuses to). The result
 * no longer conserves value: only checks that run before conservation can be tested with it.
 */
function editBody(unsigned: string, edit: (body: cst.TransactionBody) => void): string {
  const tx = cst.Transaction.fromCbor(cst.TxCBOR(unsigned));
  const body = tx.body();
  edit(body);
  // The edit grows the transaction: raise the fee so the fee check is not what refuses it.
  body.setFee(body.fee() + 100_000n);
  tx.setBody(body);
  return tx.toCbor();
}

/** Add a Shelley stake registration (kind 0, no witness needed) for the rule's script credential. */
const addRuleRegistration = (body: cst.TransactionBody) => {
  const cert = cst.Certificate.newStakeRegistration(new cst.StakeRegistration({ type: 1, hash: ruleHash } as never));
  const certs = body.certs() ?? cst.CborSet.fromCore([], cst.Certificate.fromCore);
  certs.setValues([...certs.values(), cert]);
  body.setCerts(certs);
};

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

  it("refuses a transaction missing a required signer's witness", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address, { signer: paymentKeyHash(bob.address) }));
    expect(await refusal(ledger.submitTx(signed))).toMatch(new RegExp(`missing a witness for key ${paymentKeyHash(bob.address)}`));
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

  it("refuses a transaction that does not conserve a native asset", async () => {
    const ledger = ledgerWith();
    const unit = `${"ab".repeat(28)}6d`;
    ledger.seed(alice.address, 20n * ADA, "alice");
    const [u] = await ledger.fetchAddressUTxOs(alice.address);
    u!.output.amount = [...u!.output.amount, { unit, quantity: "3" }];
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    // The token disappears from the ledger's copy of the input: the outputs now create 3 from nothing.
    u!.output.amount = u!.output.amount.filter((a) => a.unit !== unit);
    expect(await refusal(ledger.submitTx(signed))).toMatch(/value not conserved: abababababababab… -3/);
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

  it("refuses a transaction not yet valid at the current slot", async () => {
    const ledger = ledgerWith();
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address, { from: TIP_SLOT + 1 }));
    expect(await refusal(ledger.submitTx(signed))).toMatch(new RegExp(`not valid before slot ${TIP_SLOT + 1}`));
  });

  it("refuses a transaction over the max size", async () => {
    const ledger = ledgerWith(passing, { maxTxSize: 100 });
    ledger.seed(alice.address, 20n * ADA, "alice");
    const signed = await alice.w.signTx(await payment(ledger, alice, bob.address));
    expect(await refusal(ledger.submitTx(signed))).toMatch(/over max 100 B/);
  });

  it("refuses a script input spent without a redeemer", async () => {
    const ledger = ledgerWith();
    const scriptAddress = resolvePlutusScriptAddress({ code: rule.code, version: "V3" }, 0);
    ledger.seed(alice.address, 20n * ADA, "alice");
    ledger.seed(scriptAddress, 10n * ADA, "locked");
    const [locked] = await ledger.fetchAddressUTxOs(scriptAddress);
    // Mesh's builder refuses this shape, so the script input is added to the body directly.
    const unsigned = editBody(await payment(ledger, alice, bob.address), (body) => {
      const inputs = body.inputs();
      inputs.setValues([...inputs.values(), new cst.TransactionInput(cst.TransactionId(locked!.input.txHash), 0n)]);
      body.setInputs(inputs);
    });
    expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/script input .* has no redeemer/);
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
    async function withdrawal(ledger: EvaluationLedger, o: { register?: boolean } = {}) {
      const [u] = await ledger.fetchAddressUTxOs(alice.address);
      const amount = u!.output.amount;
      const built = await new MeshTxBuilder({ params })
        .txIn(u!.input.txHash, u!.input.outputIndex, amount, alice.address)
        .withdrawalPlutusScriptV3()
        .withdrawal(rewardAddress, "0")
        .withdrawalScript(rule.code)
        .withdrawalRedeemerValue("")
        .txInCollateral(u!.input.txHash, u!.input.outputIndex, amount, alice.address)
        .requiredSignerHash(paymentKeyHash(alice.address))
        .changeAddress(alice.address)
        .complete();
      const unsigned = o.register ? editBody(built, addRuleRegistration) : built;
      const declared = cst.deserializeTx(unsigned).witnessSet().redeemers()!.values()[0]!.exUnits();
      return { unsigned, signed: await alice.w.signTx(unsigned), mem: Number(declared.mem()), steps: Number(declared.steps()) };
    }

    it("refuses a redeemer whose declared budget is below what the evaluator measured", async () => {
      let measured = { memory: 0, cpu: 0 };
      const ledger = ledgerWith(async () => ({ budgets: [{ purpose: "withdraw", index: 0, ...measured }], failures: [] }));
      ledger.seed(alice.address, 20n * ADA, "alice");
      ledger.registered.add(rewardAddress);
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

    it("names a failing withdrawal by its script hash", async () => {
      const ledger = ledgerWith(async () => ({ budgets: [], failures: [{ purpose: "withdraw", index: 0, traces: ["t"], error: "e" }] }));
      ledger.seed(alice.address, 20n * ADA, "alice");
      ledger.registered.add(rewardAddress);
      const { signed } = await withdrawal(ledger);
      let caught: unknown;
      await ledger.submitTx(signed).catch((e) => (caught = e));
      expect(evaluationVerdict(caught).failingScripts).toEqual([`withdraw[0] script ${ruleHash}`]);
    });

    it("refuses scripts without enough collateral, and declared units over the per-tx max", async () => {
      const ok = async () => ({ budgets: [{ purpose: "withdraw", index: 0, memory: 1, cpu: 1 }], failures: [] });
      const poor = ledgerWith(ok, { collateralPercent: 1_000_000 });
      poor.seed(alice.address, 20n * ADA, "alice");
      poor.registered.add(rewardAddress);
      expect(await refusal(poor.submitTx((await withdrawal(poor)).signed))).toMatch(/collateral .* under 1000000% of the fee/);
      const tight = ledgerWith(ok, { maxTxExMem: "1" });
      tight.seed(alice.address, 20n * ADA, "alice");
      tight.registered.add(rewardAddress);
      expect(await refusal(tight.submitTx((await withdrawal(tight)).signed))).toMatch(/execution units .* over the per-tx max/);
    });

    it("checks a withdrawal against the reward state BEFORE the tx, and a refused tx changes no state", async () => {
      const ok = async () => ({ budgets: [{ purpose: "withdraw", index: 0, memory: 1, cpu: 1 }, { purpose: "publish", index: 0, memory: 1, cpu: 1 }], failures: [] });
      // The raised fee of the edited tx outgrows the builder's collateral return: collateral is not under test.
      const ledger = ledgerWith(ok, { collateralPercent: 0 });
      ledger.seed(alice.address, 20n * ADA, "alice");
      // Register and withdraw in one transaction: the account is not registered yet when the withdrawal is checked.
      const { signed } = await withdrawal(ledger, { register: true });
      expect(await refusal(ledger.submitTx(signed))).toMatch(/withdrawal from unregistered reward account/);
      expect(ledger.registered.size).toBe(0);
    });

    const okWithdraw = async () => ({ budgets: [{ purpose: "withdraw", index: 0, memory: 1, cpu: 1 }], failures: [] });
    /** A registered rule account and a ledger whose collateral % is 0 (edited txs outgrow the collateral return). */
    const registeredLedger = (override: Partial<typeof params> = {}) => {
      const l = ledgerWith(okWithdraw, { collateralPercent: 0, ...override });
      l.seed(alice.address, 20n * ADA, "alice");
      l.registered.add(rewardAddress);
      return l;
    };

    it("refuses more collateral inputs than the cap", async () => {
      const ledger = registeredLedger({ maxCollateralInputs: 0 });
      expect(await refusal(ledger.submitTx((await withdrawal(ledger)).signed))).toMatch(/1 collateral inputs over the max 0/);
    });

    it("refuses collateral at a script address", async () => {
      const ledger = registeredLedger();
      const scriptAddress = resolvePlutusScriptAddress({ code: rule.code, version: "V3" }, 0);
      ledger.seed(scriptAddress, 10n * ADA, "locked collateral");
      const [locked] = await ledger.fetchAddressUTxOs(scriptAddress);
      const unsigned = editBody((await withdrawal(ledger)).unsigned, (body) => {
        const coll = body.collateral()!;
        coll.setValues([new cst.TransactionInput(cst.TransactionId(locked!.input.txHash), 0n)]);
        body.setCollateral(coll);
      });
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/collateral input is not at a key address/);
    });

    it("refuses a total collateral that is not the collateral balance", async () => {
      const ledger = registeredLedger();
      const unsigned = editBody((await withdrawal(ledger)).unsigned, (body) => body.setTotalCollateral(1n));
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/total collateral 1 is not the collateral balance/);
    });

    it("refuses a script withdrawal with no redeemer", async () => {
      const ledger = registeredLedger();
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) =>
        body.setWithdrawals(new Map([[rewardAddress as never, 0n]])),
      );
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/script withdrawal .* has no redeemer/);
    });

    it("refuses a key withdrawal not signed by its stake key", async () => {
      const ledger = registeredLedger();
      const [bobRewards] = await bob.w.getRewardAddresses();
      ledger.registered.add(bobRewards!);
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) =>
        body.setWithdrawals(new Map([[bobRewards as never, 0n]])),
      );
      const stakeKey = String(cst.RewardAddress.fromAddress(cst.Address.fromBech32(bobRewards!))!.getPaymentCredential().hash);
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(new RegExp(`missing a witness for key ${stakeKey}`));
    });

    it("refuses a Plutus mint with no redeemer", async () => {
      const ledger = registeredLedger();
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) =>
        body.setMint(new Map([[`${ruleHash}6d` as never, 1n]])),
      );
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(new RegExp(`mint under policy ${ruleHash} has no redeemer`));
    });

    it("refuses a non-zero withdrawal (every reward balance here is 0)", async () => {
      const ledger = registeredLedger();
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) => body.setWithdrawals(new Map([[rewardAddress as never, 5n]])));
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/withdrawal of 5 from .*, whose balance is 0/);
    });

    it("refuses deregistering an unregistered credential", async () => {
      const ledger = ledgerWith(passing);
      ledger.seed(alice.address, 20n * ADA, "alice");
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) => {
        const cert = cst.Certificate.fromCore({ __typename: "StakeDeregistrationCertificate", stakeCredential: { type: 1, hash: ruleHash } } as never);
        const certs = cst.CborSet.fromCore([], cst.Certificate.fromCore);
        certs.setValues([cert]);
        body.setCerts(certs);
      });
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/deregistration of the unregistered/);
    });

    it("refuses a witnessed script certificate with no redeemer", async () => {
      const ledger = registeredLedger();
      const unsigned = editBody(await payment(ledger, alice, bob.address), (body) => {
        const cert = cst.Certificate.fromCore({
          __typename: "UnRegistrationCertificate",
          stakeCredential: { type: 1, hash: ruleHash },
          deposit: 2_000_000n,
        } as never);
        const certs = cst.CborSet.fromCore([], cst.Certificate.fromCore);
        certs.setValues([cert]);
        body.setCerts(certs);
      });
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/script certificate 0 has no redeemer/);
    });

    it("refuses when the evaluator returns no budget for a redeemer", async () => {
      const ledger = ledgerWith(passing, { collateralPercent: 0 });
      ledger.seed(alice.address, 20n * ADA, "alice");
      ledger.registered.add(rewardAddress);
      expect(await refusal(ledger.submitTx((await withdrawal(ledger)).signed))).toMatch(/returned no budget for withdraw\[0\]/);
    });

    it("refuses registering an already registered credential", async () => {
      const ledger = ledgerWith(passing);
      ledger.seed(alice.address, 20n * ADA, "alice");
      ledger.registered.add(rewardAddress);
      const unsigned = editBody(await payment(ledger, alice, bob.address), addRuleRegistration);
      expect(await refusal(ledger.submitTx(await alice.w.signTx(unsigned)))).toMatch(/registration of the already registered/);
    });
  });

  describe("Ogmios response parsing (fetch stubbed)", () => {
    afterEach(() => vi.unstubAllGlobals());
    const answer = (status: number, body: unknown) =>
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

    it("reads measured budgets from a passing evaluation", async () => {
      answer(200, { jsonrpc: "2.0", result: [{ validator: { purpose: "withdraw", index: 0 }, budget: { memory: 5, cpu: 7 } }] });
      expect(await ogmiosEvaluate("00")).toEqual({ budgets: [{ purpose: "withdraw", index: 0, memory: 5, cpu: 7 }], failures: [] });
    });

    it("reads every failing script with its traces from a code-3010 error", async () => {
      answer(400, {
        jsonrpc: "2.0",
        error: { code: 3010, data: [{ validator: { purpose: "withdraw", index: 0 }, error: { data: { validationError: "failed\nmore", traces: ["mandate: x"] } } }] },
      });
      expect((await ogmiosEvaluate("00")).failures).toEqual([{ purpose: "withdraw", index: 0, traces: ["mandate: x"], error: "failed" }]);
    });

    it("throws when the evaluator refuses the transaction itself", async () => {
      answer(400, { jsonrpc: "2.0", error: { code: 3117, message: "unknown inputs" } });
      await expect(ogmiosEvaluate("00")).rejects.toThrow(/refused the transaction itself/);
    });
  });

  it("encodes a UTxO with a native asset and an inline datum as an Ogmios v6 output", () => {
    const policy = "ab".repeat(28);
    expect(
      toOgmiosUtxo({
        input: { txHash: "cd".repeat(32), outputIndex: 1 },
        output: { address: "addr_test1x", amount: [{ unit: "lovelace", quantity: "2000000" }, { unit: `${policy}`, quantity: "1" }, { unit: `${policy}6d`, quantity: "3" }], plutusData: "d87980" },
      }),
    ).toEqual({
      transaction: { id: "cd".repeat(32) },
      index: 1,
      address: "addr_test1x",
      value: { ada: { lovelace: 2_000_000 }, [policy]: { "": 1, "6d": 3 } },
      datum: "d87980",
    });
  });
});
