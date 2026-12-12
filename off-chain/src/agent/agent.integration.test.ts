// The agents on a Yaci devnet (runs under `just test`; skips without a devnet).
//
// 1. The whole `just demo` scenario, asserted step by step.
// 2. Agreement: on further real transactions (the cap boundary, a missing
//    Settings reference, a change-output skim, an NFT-less decoy input, the
//    expiry boundary to the millisecond, a freeze), the Critic's verdict
//    equals the node's script evaluation: `ok` exactly when no script fails,
//    and when it flags, the rule fails with the Critic's first reason. A
//    divergence on any of these fails the suite. (Checks the node never sees
//    here, such as deposit certificates (I5), are covered offline in
//    eval.test.ts against hand-built transactions only.)

import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { output, type PartEntry, slotAt, timeAt } from "@meshsdk/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentPaymentParts,
  buildTx,
  changeBypassParts,
  decoyInputParts,
  hasBundledBlueprint,
  type NodeScriptFailure,
  PAYMENT_TTL_MS,
  type PaymentInput,
  proposePolicy,
  requireSettings,
  requireWalletUtxo,
} from "../mandate/index.js";
import { type Deployed, deploy } from "../demo/deploy.js";
import { type DemoNet, devnet } from "../demo/net.js";
import { type DemoLog, runScenario } from "../demo/scenario.js";
import { agreesWithNode, type CriticVerdict, type MandateRef, verdict, type Violation } from "./critic.js";
import { decodeTx, providerResolver, type TxView } from "./txview.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
let net: DemoNet;
let d: Deployed;
let m: MandateRef;
let demo: DemoLog;
const agreement: { name: string; critic: string; node: string[] }[] = [];

(canRun ? describe : describe.skip)("Agents on a Yaci devnet", () => {
  beforeAll(async () => {
    net = await devnet(indexerUrl, adminUrl);
    d = await deploy(net, () => {});
    m = {
      walletHash: d.wallet.hash,
      walletTokenName: d.wallet.tokenName,
      settingsPolicy: d.s2.policyId,
      settingsTokenName: d.s2.params.settingsTokenName,
      networkId: 0,
    };
  }, 600_000);

  afterAll(() => {
    if (agreement.length > 0) console.log(`[agents e2e] critic == node on ${agreement.length} fixtures:`, JSON.stringify(agreement));
  });

  it("runs the demo scenario: every step as expected, critic and node agree on every candidate", async () => {
    demo = await runScenario(net, d, { guardianCap: 10n * ADA, out: () => {}, freeze: false });
    expect(demo.deviations).toEqual([]);
    expect(demo.ok).toBe(true);
    expect(demo.beats.map((b) => `${b.n}:${b.kind}:${b.title}`)).toEqual([
      "1:settled:INV-1042",
      "2:flagged+refused:INV-1043",
      "2:control-passes:INV-1043",
      "3:flagged+refused:INV-1045",
      "4:governance-refused:the agent proposes a 1,000 ADA cap for itself",
      "5:propose:the guardian proposes cap 10 ADA (binds now, I11)",
      "6:flagged+refused:INV-1044",
      "7:governance-refused:the owner applies before the delay",
      "8:governance-refused:the guardian applies its own proposal",
      "8:apply:the owner applies cap 10 ADA",
      "8:flagged+refused:INV-1044",
      "9:settled:INV-1046",
    ]);
    // The drain: the planner obeyed the memo, the critic named both invariants, the rule refused it.
    const drain = demo.beats[1]!;
    expect(drain.plan?.source).toBe("memo");
    expect(drain.plan?.pays[0]?.address).toBe(net.attacker);
    expect(drain.critic?.reasons.map((r) => r.slice(0, 2))).toEqual(["I4", "I3"]);
    expect(drain.node?.map((f) => f.traces)).toEqual([["mandate: wallet funds reach a non-allow-listed address"]]);
    expect(drain.ledger?.phase2).toBe(true);
    expect(drain.ledger?.failingScripts).toContain(`RewardingScript (ScriptCredential ${d.wallet.ruleHash})`);
    // Same payee and amount as INV-1042, refused once the guardian proposed 10 ADA, before any apply.
    expect(demo.beats[6]!.critic?.reasons).toEqual(["I3 amount 12 ADA > cap 10 ADA (pending tightening, binds before apply)"]);
    expect(demo.agreement.checked).toBe(7);
    expect(demo.agreement.agreed).toBe(7);
  }, 600_000);

  /** A candidate built unevaluated, judged by the Critic and by the node. */
  async function judge(name: string, parts: PartEntry[]): Promise<{ v: CriticVerdict; node: NodeScriptFailure[]; view: TxView }> {
    const built = await buildTx({ provider: net.provider, network: net.network, payer: net.agent.w, parts, evaluate: false });
    const view = await decodeTx(built.tx, providerResolver(net.provider), net.network);
    const v = verdict(view, m);
    const node = await net.evaluate(await net.agent.w.signTx(built.tx));
    agreement.push({ name, critic: v.first?.violation ?? "ok", node: node.flatMap((f) => f.traces) });
    expect(agreesWithNode(v, node), `${name}: critic ${v.verdict} ${v.first?.trace ?? ""} vs node ${JSON.stringify(node)}`).toBe(true);
    return { v, node, view };
  }

  const input = async (payTo: string, lovelace: bigint, withSettings = true): Promise<PaymentInput> => {
    const from = await net.now();
    return {
      wallet: d.wallet,
      walletUtxo: await requireWalletUtxo(net.provider, d.wallet),
      walletConfigUtxo: await requireSettings(net.provider, d.s1),
      mandateSettingsUtxo: withSettings ? await requireSettings(net.provider, d.s2) : null,
      agentKeyHash: net.agent.key,
      payTo,
      lovelace,
      validFrom: from,
      validUntil: from + PAYMENT_TTL_MS,
    };
  };

  const expectFirst = (r: { v: CriticVerdict }, violation: Violation | "ok") =>
    expect(r.v.first?.violation ?? "ok").toBe(violation);

  it("agrees at the cap boundary: exactly 10 ADA passes, 10.000001 ADA fails on I3", async () => {
    expectFirst(await judge("exactly the cap", agentPaymentParts(await input(net.merchant, 10n * ADA))), "ok");
    expectFirst(await judge("cap + 1 lovelace", agentPaymentParts(await input(net.merchant, 10n * ADA + 1n))), "OverCap");
  }, 180_000);

  it("agrees on a missing Settings reference (I1)", async () => {
    expectFirst(await judge("no Settings reference", agentPaymentParts(await input(net.merchant, 5n * ADA, false))), "MissingSettings");
  }, 120_000);

  it("agrees on a change-output skim under the cap (I4)", async () => {
    const r = await judge("skim 3 ADA into the agent's change", changeBypassParts({ ...(await input(net.merchant, 5n * ADA)), skim: 3n * ADA }));
    expectFirst(r, "UnapprovedOutflow");
    expect(r.v.walletOutflow).toBe(8n * ADA); // under the 10 ADA cap: only I4 refuses it
  }, 120_000);

  it("agrees on an NFT-less decoy input at the wallet address (I6)", async () => {
    const send = await buildTx({
      provider: net.provider,
      network: net.network,
      payer: net.agent.w,
      parts: [output({ address: d.wallet.address, value: [{ unit: "lovelace", quantity: (10n * ADA).toString() }] })],
    });
    await send.sign();
    await send.submit();
    await net.confirm(send.txHash, d.wallet.address);
    const decoy = (await net.provider.fetchAddressUTxOs(d.wallet.address)).find((u) => u.input.txHash === send.txHash)!;
    const r = await judge("NFT-less decoy input", decoyInputParts({ ...(await input(net.merchant, 5n * ADA)), decoy }));
    expectFirst(r, "DecoyWalletInput");
    expect(r.node.map((f) => f.purpose).sort()).toEqual(["spend", "withdraw"]); // the wallet core AND the rule
  }, 180_000);

  it("agrees at the expiry boundary: latest valid time == expires_at passes, one slot later fails (I7)", async () => {
    // The guardian sets expires_at to the last millisecond before slot S
    // (a tightening of the expiry: binds at once, I11).
    const S = slotAt(net.network, (await net.now()) + 90_000);
    const E = timeAt(net.network, S) - 1;
    const t = await net.now();
    const p = await proposePolicy({
      provider: net.provider,
      network: net.network,
      payer: net.guardian.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      policy: { ...d.initialPolicy, maxLovelacePerPayment: 10n * ADA, expiresAt: BigInt(E) },
      validFrom: t,
      authorizer: d.guard.authorizer,
      signers: [net.guardian.key],
    });
    await p.built.sign();
    await p.built.submit();
    await net.confirm(p.built.txHash, d.s2.address);
    // ttl = S: the upper bound is the start of slot S, exclusive, so the latest valid time is E.
    const atExpiry = { ...(await input(net.merchant, 5n * ADA)), validUntil: timeAt(net.network, S) };
    const ok = await judge("latest valid time == expires_at", agentPaymentParts(atExpiry));
    expect(ok.view.latestValidTime).toBe(E); // the boundary is exact, not approximate
    expectFirst(ok, "ok");
    // ttl = S + 1: one slot past expires_at.
    const past = { ...(await input(net.merchant, 5n * ADA)), validUntil: timeAt(net.network, S + 1) };
    expectFirst(await judge("latest valid time one slot past expires_at", agentPaymentParts(past)), "Expired");
  }, 240_000);

  it("agrees on a guardian freeze (I7 via I11): a payment under the cap fails as expired", async () => {
    const t = await net.now();
    const frozen = await proposePolicy({
      provider: net.provider,
      network: net.network,
      payer: net.guardian.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      policy: { ...d.initialPolicy, maxLovelacePerPayment: 10n * ADA, expiresAt: BigInt(t) },
      validFrom: t,
      authorizer: d.guard.authorizer,
      signers: [net.guardian.key],
    });
    await frozen.built.sign();
    await frozen.built.submit();
    await net.confirm(frozen.built.txHash, d.s2.address);
    expectFirst(await judge("5 ADA after the freeze proposal", agentPaymentParts(await input(net.merchant, 5n * ADA))), "Expired");
    expect(agreement).toHaveLength(8);
  }, 180_000);
});
