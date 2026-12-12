// Offline unit tests of the Mandate off-chain codecs and parsers (no devnet).

import { serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it, vi } from "vitest";
import { hasBundledBlueprint } from "./chain.js";
import { tightenGuard } from "./guard.js";
import {
  decodeMandateSettings,
  mandateSettingsToData,
  type MandatePolicy,
  settingsDatumOf,
} from "./settings.js";
import { koiosEvaluate } from "../demo/net.js";
import { explainRejection, isLegacyEvaluationPass, ledgerVerdict, nodeEvaluation, subtractLovelace } from "./spend.js";
import { mandateRuleScript, paymentKeyHash, walletFromParams } from "./wallet.js";

// Two preprod role addresses of this project (public data).
const MERCHANT =
  "addr_test1qznka80k4n05swmkm3mtska5qjyjadz72w0ppxcw9pcmadtmrye8qw7c8g3hvq9d6muj9tz9g5ggk245nzf35pc90was48r7s9";
const SUPPLIER =
  "addr_test1qzem6y606et3hcl2evsgzvg2hrt9uymdtl5lkzv6mx9yxvmthc5nvk5wx47jjpsd3gtu4yc287a9mqjd4xpfvaqvtwjqecmsge";

const policy: MandatePolicy = {
  maxLovelacePerPayment: 25_000_000n,
  allowedRecipients: [MERCHANT, SUPPLIER],
  expiresAt: 1_900_000_000_000n,
};

/** A Settings UTxO carrying `datum` (only the fields the decoders read). */
const settingsUtxo = (datumCbor: string) =>
  ({
    input: { txHash: "00".repeat(32), outputIndex: 0 },
    output: { address: "addr_test1", amount: [], plutusData: datumCbor },
  }) as never;

describe("Mandate Settings datum", () => {
  const cbor = (next: MandatePolicy | null) =>
    serializeData(
      settingsDatumToData({
        current: mandateSettingsToData(policy),
        next: next ? mandateSettingsToData(next) : null,
        nextApply: next ? 1_800_000_000_000 : null,
      }),
    );

  it("decodes current, and a pending next with its apply time", () => {
    const tighter = { ...policy, maxLovelacePerPayment: 10_000_000n };
    const view = decodeMandateSettings(cbor(tighter));
    expect(view.current).toEqual({
      maxLovelacePerPayment: 25_000_000n,
      recipientKeyHashes: [paymentKeyHash(MERCHANT), paymentKeyHash(SUPPLIER)],
      expiresAt: 1_900_000_000_000n,
    });
    expect(view.next?.maxLovelacePerPayment).toBe(10_000_000n);
    expect(view.nextApply).toBe(1_800_000_000_000);
    expect(decodeMandateSettings(cbor(null)).next).toBeNull();
  });

  it("re-encodes the on-chain datum byte for byte (proposals keep `current` exactly)", () => {
    for (const next of [null, { ...policy, expiresAt: 1n }]) {
      const original = cbor(next);
      expect(serializeData(settingsDatumToData(settingsDatumOf(settingsUtxo(original))))).toBe(original);
    }
  });

  it("keeps integers above 2^53 exact through decode and re-encode", () => {
    const big = { ...policy, maxLovelacePerPayment: 2n ** 60n + 1n, expiresAt: 2n ** 62n + 3n };
    const original = serializeData(settingsDatumToData({ current: mandateSettingsToData(big), next: null, nextApply: null }));
    expect(decodeMandateSettings(original).current.maxLovelacePerPayment).toBe(2n ** 60n + 1n);
    expect(serializeData(settingsDatumToData(settingsDatumOf(settingsUtxo(original))))).toBe(original);
  });

  it("refuses a datum that is not a MandateSettings record", () => {
    const wrong = serializeData(settingsDatumToData({ current: 42n, next: null, nextApply: null }));
    expect(() => decodeMandateSettings(wrong)).toThrow(/not a MandateSettings record/);
  });
});

describe("payment arithmetic", () => {
  it("takes lovelace off the lovelace entry only", () => {
    const amount = [
      { unit: "lovelace", quantity: "200000000" },
      { unit: "ab".repeat(28) + "01", quantity: "1" },
    ];
    expect(subtractLovelace(amount, 12_000_000n)).toEqual([
      { unit: "lovelace", quantity: "188000000" },
      { unit: "ab".repeat(28) + "01", quantity: "1" },
    ]);
  });
});

describe("rejection parsing", () => {
  it("collects traces and failed scripts from a Mesh evaluation error chain", () => {
    const err = Object.assign(new Error("withdrawal: script evaluation failed"), {
      details: {
        failures: [
          { tag: "REWARD", index: 0, part: "withdrawal", message: "Error evaluated", logs: ["mandate: mandate expired"] },
        ],
      },
    });
    const r = explainRejection(err);
    expect(r.scriptLogs).toEqual(["mandate: mandate expired"]);
    expect(r.failed).toEqual([{ tag: "REWARD", index: 0, part: "withdrawal", label: undefined, message: "Error evaluated" }]);
  });

  it("reads the ledger's phase-2 verdict and the failing script credentials", () => {
    const h = "ab".repeat(28);
    const node =
      `ConwayUtxowFailure (... ValidationTagMismatch (IsValid True) ...) [RewardingScript (ScriptCredential ${h}),` +
      ` SpendingScript (TxOutRef (TxId ${h}) 0), SpendingScript (TxOutRef {txOutRefId = ${h}, txOutRefIdx = 1})]`;
    const v = ledgerVerdict({ message: node, scriptLogs: [], failed: [], causes: [] });
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([
      `RewardingScript (ScriptCredential ${h})`,
      `SpendingScript (TxOutRef (TxId ${h}) 0)`,
      `SpendingScript (TxOutRef {txOutRefId = ${h}, txOutRefIdx = 1})`,
    ]);
  });

  it("reads every failing script and its traces from an Ogmios EvaluateTx failure", async () => {
    // The shape Yaci Store returns (HTTP 400 wrapping Ogmios' jsonwsp response), as a JSON string.
    const ogmios = {
      result: {
        EvaluationFailure: {
          code: 3010,
          data: [
            { validator: { index: 1, purpose: "spend" }, error: { code: 3012, data: { validationError: "An error has occurred:\n...", traces: [] } } },
            { validator: { index: 0, purpose: "withdraw" }, error: { code: 3012, data: { validationError: "x", traces: ["mandate: wallet-address input without the wallet NFT"] } } },
          ],
        },
      },
    };
    const provider = {
      evaluateTx: async () => {
        throw JSON.stringify({ data: { status_code: 400, error: "Bad Request", message: JSON.stringify(ogmios) } });
      },
    };
    expect(await nodeEvaluation(provider, "84a4")).toEqual([
      { purpose: "spend", index: 1, traces: [], error: "An error has occurred:" },
      { purpose: "withdraw", index: 0, traces: ["mandate: wallet-address input without the wallet NFT"], error: "x" },
    ]);
    expect(await nodeEvaluation({ evaluateTx: async () => [] }, "84a4")).toEqual([]);
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("parameterised scripts", () => {
  const key = (b: string) => b.repeat(28);

  it("the rule's hash depends on every parameter (one rule instance per wallet and Settings)", () => {
    const base = { walletHash: key("01"), walletTokenName: key("02"), settingsPolicy: key("03"), settingsTokenName: "73657474696e6773" };
    const hash = (p: typeof base) => mandateRuleScript(p).code;
    const variants = [
      { ...base, walletHash: key("04") },
      { ...base, walletTokenName: key("05") },
      { ...base, settingsPolicy: key("06") },
      { ...base, settingsTokenName: "6f74686572" },
    ];
    for (const v of variants) expect(hash(v)).not.toBe(hash(base));
    expect(hash({ ...base })).toBe(hash(base));
  });

  it("the guard is bound to its guardian and owner, and is the Settings propose_auth credential", () => {
    const g = tightenGuard({ guardianKeyHash: key("0a"), ownerKeyHash: key("0b") });
    expect(g.credential).toEqual({ kind: "script", hash: g.hash });
    expect(g.authorizer.scriptCbor).toBe(g.script.code);
    expect(tightenGuard({ guardianKeyHash: key("0b"), ownerKeyHash: key("0a") }).hash).not.toBe(g.hash);
    expect(() => tightenGuard({ guardianKeyHash: key("0a"), ownerKeyHash: key("0a") })).toThrow(/different keys/);
  });

  it("every wallet names the deposit guard as its only depositor unless opted out", () => {
    const params = {
      seedUtxo: { txHash: "0c".repeat(32), outputIndex: 0 },
      settingsPolicy: key("0d"),
      settingsTokenName: "73657474696e6773",
      walletTokenName: key("0e"),
      admin: { kind: "key" as const, hash: key("0f") },
    };
    const guarded = walletFromParams(params, key("10"), 0);
    expect(guarded.depositGuard).toBeDefined();
    expect(guarded.datum.depositors).toEqual([{ scriptHash: guarded.depositGuardHash, data: 0 }]);
    expect(guarded.datum.spenders).toEqual([{ scriptHash: guarded.ruleHash, data: 0 }]);
    const open = walletFromParams(params, key("10"), 0, undefined, false);
    expect(open.depositGuard).toBeUndefined();
    expect(open.datum.depositors).toEqual([]);
    expect(open.hash).toBe(guarded.hash);
    expect(open.ruleHash).toBe(guarded.ruleHash);
  });
});

describe("an evaluator answer is a pass only when it looks like one", () => {
  const legacy = (result: unknown) => ({
    evaluateTx: async () => {
      throw JSON.stringify({ type: "jsonwsp/response", result });
    },
  });

  it("Ogmios v5 (Yaci): budgets per script are a pass; any other EvaluationResult is not", async () => {
    expect(await nodeEvaluation(legacy({ EvaluationResult: { "spend:0": { memory: 1700, steps: 476468 } } }), "84a4")).toEqual([]);
    expect(isLegacyEvaluationPass({ EvaluationResult: { "withdrawal:0": { memory: 1, steps: 2 } } })).toBe(true);
    for (const shape of [
      { EvaluationResult: {} },
      { EvaluationResult: { "spend:0": { error: "script failed" } } },
      { EvaluationResult: { "spend:0": { memory: 1, steps: 2 } }, EvaluationFailure: { ScriptFailures: {} } },
      { EvaluationResult: [] },
      { EvaluationResult: "ok" },
    ]) {
      expect(isLegacyEvaluationPass(shape)).toBe(false);
      await expect(nodeEvaluation(legacy(shape), "84a4")).rejects.toBeDefined();
    }
  });

  it("Ogmios v6 (Koios): a result list is a pass, a 3010 error lists the failures, anything else throws", async () => {
    const answer = (body: unknown, status = 200) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
    try {
      vi.stubGlobal("fetch", answer({ jsonrpc: "2.0", method: "evaluateTransaction", result: [{ validator: { index: 0, purpose: "withdraw" }, budget: { memory: 1, cpu: 2 } }] }));
      expect(await koiosEvaluate("84a4", "http://koios.invalid")).toEqual([]);
      vi.stubGlobal("fetch", answer({ jsonrpc: "2.0", method: "evaluateTransaction", result: [] }));
      expect(await koiosEvaluate("84a4", "http://koios.invalid")).toEqual([]);
      for (const body of [{ jsonrpc: "2.0", method: "evaluateTransaction" }, { jsonrpc: "2.0", result: {} }, { jsonrpc: "2.0", result: "ok" }]) {
        vi.stubGlobal("fetch", answer(body));
        await expect(koiosEvaluate("84a4", "http://koios.invalid")).rejects.toThrow(/no error and no evaluation result/);
      }
      vi.stubGlobal(
        "fetch",
        answer(
          {
            jsonrpc: "2.0",
            error: {
              code: 3010,
              message: "Some scripts of the transactions terminated with error(s).",
              data: [{ validator: { index: 0, purpose: "withdraw" }, error: { message: "x", data: { validationError: "boom\nmore", traces: ["mandate: payment exceeds the per-payment cap"] } } }],
            },
          },
          400,
        ),
      );
      expect(await koiosEvaluate("84a4", "http://koios.invalid")).toEqual([
        { purpose: "withdraw", index: 0, traces: ["mandate: payment exceeds the per-payment cap"], error: "boom" },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
