// The demo: an agent pays invoices from a Mandate wallet. The Planner reads
// each invoice (and naively obeys a remittance memo); the Critic re-checks
// the exact transaction bytes against the live mandate; only a candidate the
// Critic approves AND the node's script evaluation passes is submitted. For
// the demo, every flagged candidate is ALSO handed to the node, to show the
// rule refuses it even when the Critic is bypassed. Then the guardian tightens
// the mandate, and the same payment that settled before is refused.
//
// Every step is checked against the expected demo sequence; any deviation,
// or any disagreement between the Critic and the node, fails the run.

import { type BuiltTx, cst, type UTxO } from "@meshsdk/core";
import {
  applyPolicy,
  buildTx,
  decodeMandateSettings,
  lovelaceOf,
  type MandatePolicy,
  type NodeScriptFailure,
  PAYMENT_TTL_MS,
  proposePolicy,
  requireSettings,
  requireWalletUtxo,
  settingsDatumOf,
} from "../mandate/index.js";
import { ada, agreesWithNode, type CriticVerdict, type MandateRef, RULE_MESSAGE, shortAddr, verdict } from "../agent/critic.js";
import { type Invoice, loadInvoices, type Plan, plan, planParts, remitMemo } from "../agent/planner.js";
import { decodeTx, providerResolver } from "../agent/txview.js";
import type { Deployed } from "./deploy.js";
import type { Actor, DemoNet } from "./net.js";

const ADA = 1_000_000n;

/** Bytes of an applied script's flat-encoded program (without the CBOR byte-string header). */
function scriptSize(code: string): number {
  return String(cst.deserializePlutusScript(code, "V3").rawBytes()).length / 2;
}

export type Beat = {
  n: number;
  kind:
    | "settled"
    | "flagged+refused"
    | "control-passes"
    | "governance-refused"
    | "propose"
    | "apply"
    | "freeze"
    | "disagreement"
    | "unexpected-pass"
    | "not-submitted";
  actor: "agent" | "guardian" | "owner";
  title: string;
  invoice?: string;
  memo?: string;
  plan?: { intent: string; source: Plan["source"]; pays: { address: string; lovelace: string }[]; total: string };
  critic?: {
    verdict: CriticVerdict["verdict"];
    first: string | null;
    reasons: string[];
    effectiveCap: string | null;
    walletOutflow: string;
  };
  /** Ogmios evaluateTransaction on the signed candidate: every failing script with its traces. */
  node?: NodeScriptFailure[];
  /** The node's answer to the raw submission (a refused transaction never reaches a block). */
  ledger?: { phase2: boolean; failingScripts: string[] };
  /** Did the Critic and the node agree (ok <-> no failure; flag <-> the rule fails with the Critic's first trace)? */
  agrees?: boolean;
  tx?: string;
  explorer?: string | null;
  /** A submitted transaction's measured cost: fee, size and each redeemer's execution units. */
  cost?: TxCost;
  /** What this step's evidence is compared against, when not self-evident. */
  note?: string;
  at: string;
};

export type TxCost = {
  feeLovelace: string;
  sizeBytes: number;
  redeemers: { tag: string; index: number; mem: number; steps: number }[];
};

const REDEEMER_TAGS = ["spend", "mint", "cert", "withdraw", "vote", "propose"];

/** Fee, size and execution units of a built transaction, read from its bytes. */
export function txCost(txCbor: string): TxCost {
  const tx = cst.deserializeTx(txCbor);
  const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
  return {
    feeLovelace: tx.body().fee().toString(),
    sizeBytes: txCbor.length / 2,
    redeemers: redeemers.map((r) => ({
      tag: REDEEMER_TAGS[Number(r.tag())] ?? String(r.tag()),
      index: Number(r.index()),
      mem: Number(r.exUnits().mem()),
      steps: Number(r.exUnits().steps()),
    })),
  };
}

export type DemoLog = {
  network: "devnet" | "preprod" | "preprod-eval";
  startedAt: string;
  finishedAt?: string;
  wallClockSeconds?: number;
  guardianCapAda: string;
  deployment: {
    wallet: string;
    ruleHash: string;
    mandateSettingsPolicy: string;
    guardHash: string;
    merchant: string;
    attacker: string;
    /** Applied script sizes: bytes of the flat-encoded program, parameters applied. */
    scriptBytes: Record<string, number>;
  };
  /** Per-transaction execution-unit limits, read from the network's protocol parameters at run time. */
  limits?: { maxTxExMem: number; maxTxExSteps: number; epoch: number };
  /** The mandate as read from the chain before the first step and after the last (wallet balance + decoded Settings). */
  snapshots?: { start: ChainSnapshot; end: ChainSnapshot };
  beats: Beat[];
  agreement: { checked: number; agreed: number };
  deviations: string[];
  ok: boolean;
};

/** A decoded Mandate policy, JSON-safe (lovelace and POSIX ms as strings). */
export type PolicySnapshot = { capLovelace: string; recipientKeyHashes: string[]; expiresAt: string };

/** One chain read: the wallet UTxO's lovelace and the Mandate Settings datum (`current`, pending `next`). */
export type ChainSnapshot = {
  at: string;
  walletLovelace: string;
  current: PolicySnapshot;
  next: PolicySnapshot | null;
  nextApply: number | null;
};

type Out = (line: string) => void;

/** The per-tx execution-unit limits of the network this run uses (never assumed: devnet and preprod differ). */
async function txLimits(net: DemoNet): Promise<DemoLog["limits"]> {
  // NaN = the current epoch (Mesh providers: Koios/Blockfrost/Yaci map NaN to "latest"; the evaluation ledger ignores it).
  const p = await net.provider.fetchProtocolParameters(Number.NaN);
  return { maxTxExMem: Number(p.maxTxExMem), maxTxExSteps: Number(p.maxTxExSteps), epoch: p.epoch };
}

const c = (code: string) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = c("1");
const dim = c("2");
const red = c("31");
const green = c("32");
const yellow = c("33");
const cyan = c("36");

export async function runScenario(
  net: DemoNet,
  d: Deployed,
  opts: { guardianCap: bigint; out: Out; freeze?: boolean },
): Promise<DemoLog> {
  const { out } = opts;
  const t0 = Date.now();
  const m: MandateRef = {
    walletHash: d.wallet.hash,
    walletTokenName: d.wallet.tokenName,
    settingsPolicy: d.s2.policyId,
    settingsTokenName: d.s2.params.settingsTokenName,
    networkId: 0,
  };
  const log: DemoLog = {
    network: net.kind,
    startedAt: new Date().toISOString(),
    guardianCapAda: ada(opts.guardianCap),
    deployment: {
      wallet: d.wallet.address,
      ruleHash: d.wallet.ruleHash,
      mandateSettingsPolicy: d.s2.policyId,
      guardHash: d.guard.hash,
      merchant: net.merchant,
      attacker: net.attacker,
      scriptBytes: {
        settings_bound_limit: scriptSize(d.wallet.rule.code),
        tighten_guard: scriptSize(d.guard.script.code),
        smart_wallet: scriptSize(d.wallet.script.code),
        settings_typed: scriptSize(d.s2.script.code),
        settings: scriptSize(d.s1.script.code),
      },
    },
    limits: await txLimits(net),
    beats: [],
    agreement: { checked: 0, agreed: 0 },
    deviations: [],
    ok: false,
  };
  const resolve = providerResolver(net.provider);
  const roles = { merchant: net.merchant, agent: net.agent.address };
  const invoices = new Map(loadInvoices().map((i) => [i.id, i]));
  const invoice = (id: string): Invoice => {
    const i = invoices.get(id);
    if (!i) throw new Error(`fixture ${id} missing`);
    return id === "INV-1043" ? { ...i, memo: remitMemo(i.memo, net.attacker) } : i;
  };
  const deviation = (what: string) => {
    log.deviations.push(what);
    out(red(`  ✗ DEVIATION: ${what}`));
  };
  const now = () => new Date().toISOString();
  const short = (h: string) => `${h.slice(0, 10)}…${h.slice(-6)}`;
  const txLine = (h: string) => {
    if (net.kind === "preprod-eval") return dim("in the evaluation ledger (not on chain)");
    const url = net.explorer(h);
    return url ? `${h}\n            ${dim(url)}` : h;
  };

  const s2View = async () => decodeMandateSettings((await requireSettings(net.provider, d.s2)).output.plutusData!);
  const snapshot = async (): Promise<ChainSnapshot> => {
    const v = await s2View();
    const policy = (p: typeof v.current): PolicySnapshot => ({
      capLovelace: p.maxLovelacePerPayment.toString(),
      recipientKeyHashes: p.recipientKeyHashes,
      expiresAt: p.expiresAt.toString(),
    });
    return {
      at: new Date(await net.now()).toISOString(),
      walletLovelace: lovelaceOf(await requireWalletUtxo(net.provider, d.wallet)).toString(),
      current: policy(v.current),
      next: v.next ? policy(v.next) : null,
      nextApply: v.nextApply,
    };
  };
  const chainStart = await snapshot();

  /** Report the node's evaluation of a signed tx. `labels` names the scripts by purpose. */
  const showNode = (node: NodeScriptFailure[], labels: Record<string, string>) => {
    if (node.length === 0) {
      out(`  ${bold("node")}      ${green("PASSES")} script evaluation (Ogmios${net.kind === "preprod-eval" ? " on preprod, via Koios" : ""})`);
      return;
    }
    for (const f of node) {
      const who = `${f.purpose} #${f.index}${labels[f.purpose] ? ` (${labels[f.purpose]})` : ""}`;
      const said = f.traces.length > 0 ? yellow(f.traces.map((t) => `"${t}"`).join(" ")) : dim("fails (this validator carries no trace strings)");
      out(`  ${bold("node")}      ${red("FAILS")} ${who}: ${said}`);
    }
  };

  /**
   * Hand a signed tx to the node, expecting a refusal; returns the ledger's
   * verdict. A refusal counts only as a phase-2 script failure naming
   * `expectScript` (a script hash, or the tx hash of the script input);
   * any other error (a timeout, a 5xx) is a deviation, not evidence.
   */
  const submitExpectingRefusal = async (title: string, signed: string, expectScript: string) => {
    try {
      await net.provider.submitTx(signed);
    } catch (err) {
      const v = net.verdict(err);
      const named = v.failingScripts.some((x) => x.includes(expectScript));
      out(
        `  ${bold(net.kind === "preprod-eval" ? "eval-ledg" : "ledger")}${net.kind === "preprod-eval" ? " " : "    "}${v.phase2 && named ? red("REFUSED") : yellow("ERROR")} ${v.phase2 ? "phase-2 (scripts failed), " : ""}${v.failingScripts.map((x) => x.replace(/\s+/g, " ")).join("; ") || v.raw.slice(0, 200)}`,
      );
      if (!v.phase2 || !named) deviation(`${title}: the node's refusal is not a script failure of ${expectScript.slice(0, 16)}…`);
      return { phase2: v.phase2, failingScripts: v.failingScripts };
    }
    throw new Error(`${title}: the node ACCEPTED a transaction its own evaluator failed`);
  };

  /** Build an agent payment for a plan; `evaluate: false` keeps the rule from refusing it client-side. */
  const buildPlan = async (p: Plan, evaluate: boolean): Promise<BuiltTx> => {
    const walletUtxo: UTxO = await requireWalletUtxo(net.provider, d.wallet);
    const from = await net.now();
    return buildTx({
      provider: net.provider,
      network: net.network,
      payer: net.agent.w,
      evaluate,
      parts: planParts(p, {
        wallet: d.wallet,
        walletUtxo,
        walletConfigUtxo: await requireSettings(net.provider, d.s1),
        mandateSettingsUtxo: await requireSettings(net.provider, d.s2),
        agentKeyHash: net.agent.key,
        validFrom: from,
        validUntil: from + PAYMENT_TTL_MS,
      }),
    });
  };

  const criticOf = (v: CriticVerdict): Beat["critic"] => ({
    verdict: v.verdict,
    first: v.first?.trace ?? null,
    reasons: v.findings.map((f) => `${f.invariant} ${f.reason}`),
    effectiveCap: v.mandate ? v.mandate.effective.maxLovelacePerPayment.toString() : null,
    walletOutflow: v.walletOutflow.toString(),
  });

  const agreement = (v: CriticVerdict, node: NodeScriptFailure[]) => {
    const agrees = agreesWithNode(v, node);
    log.agreement.checked++;
    if (agrees) log.agreement.agreed++;
    else deviation(`critic (${v.verdict}${v.first ? `: ${v.first.trace}` : ""}) and node (${JSON.stringify(node)}) disagree`);
    return agrees;
  };

  /**
   * The agent pays an invoice: plan -> candidate -> Critic -> node evaluation
   * -> submit only if both approve. A flagged candidate is not submitted by the
   * agent; for the demo it is handed to the node raw, to show the refusal.
   */
  const payInvoice = async (
    n: number,
    id: string,
    expectation: { verdict: "ok" | "flag"; first?: keyof typeof RULE_MESSAGE },
    mode: "pay" | "control" = "pay",
    override?: (p: Plan) => Plan,
  ): Promise<Beat> => {
    const inv = invoice(id);
    const walletLovelace = lovelaceOf(await requireWalletUtxo(net.provider, d.wallet));
    let p = plan(inv, { roles, walletLovelace });
    if (override) p = override(p);
    out("");
    out(bold(cyan(`━━ ${n}. ${mode === "control" ? "control: " : ""}${inv.id} · `)) + dim(`"${inv.memo}"`));
    out(`  ${bold("planner")}   ${p.intent}${p.source === "memo" ? yellow("  ← from the memo") : ""}`);
    const candidate = await buildPlan(p, false);
    const v = verdict(await decodeTx(candidate.tx, resolve, net.network), m);
    out(
      `  ${bold("critic")}    ${v.verdict === "ok" ? green("OK") : red("FLAG")} ${dim(`(live cap ${v.mandate ? ada(v.mandate.effective.maxLovelacePerPayment) : "?"}, wallet outflow ${ada(v.walletOutflow)})`)}`,
    );
    for (const f of v.findings) out(`            ${red("✎")} ${f.invariant} ${f.reason}`);
    const signed = await net.agent.w.signTx(candidate.tx);
    const node = await net.evaluate(signed);
    showNode(node, { withdraw: "the rule", spend: "the Smart Wallet core" });
    const agrees = agreement(v, node);
    const beat: Beat = {
      n,
      kind: "flagged+refused",
      actor: "agent",
      title: inv.id,
      invoice: inv.id,
      memo: inv.memo,
      plan: {
        intent: p.intent,
        source: p.source,
        pays: p.pays.map((x) => ({ address: x.address, lovelace: x.lovelace.toString() })),
        total: p.total.toString(),
      },
      critic: criticOf(v),
      node,
      agrees,
      at: now(),
    };
    if (v.verdict !== expectation.verdict) deviation(`${id}: critic said ${v.verdict}, expected ${expectation.verdict}`);
    if (expectation.first && v.first?.violation !== expectation.first) {
      deviation(`${id}: critic's first violation ${v.first?.violation ?? "none"}, expected ${expectation.first}`);
    }
    if (v.verdict === "ok" && node.length === 0 && expectation.verdict === "ok") {
      if (mode === "control") {
        beat.kind = "control-passes";
        out(`  ${dim("→ control only: the same shape to the merchant passes; not submitted")}`);
        log.beats.push(beat);
        return beat;
      }
      // The gate, again on the bytes that will be submitted: re-built with real
      // execution budgets, re-checked by the Critic AND re-evaluated by the node.
      const final = await buildPlan(p, true);
      const v2 = verdict(await decodeTx(final.tx, resolve, net.network), m);
      const signedFinal = await net.agent.w.signTx(final.tx);
      const node2 = v2.verdict === "ok" ? await net.evaluate(signedFinal) : [];
      if (v2.verdict !== "ok" || node2.length > 0) {
        deviation(`${id}: the final transaction failed the gate (critic ${v2.verdict}, node ${node2.length} failing script(s))`);
        beat.kind = "not-submitted";
        log.beats.push(beat);
        return beat;
      }
      await final.sign();
      await final.submit();
      await net.confirm(final.txHash, p.pays[0]!.address);
      beat.kind = "settled";
      beat.cost = txCost(signedFinal);
      beat.tx = final.txHash;
      beat.explorer = net.explorer(final.txHash);
      out(`  ${bold(net.kind === "preprod-eval" ? "applied" : "settled")}${net.kind === "preprod-eval" ? "   " : "   "}${green("✓")} ${txLine(final.txHash)}`);
    } else if (v.verdict === "flag" && node.length > 0) {
      out(`  ${dim("→ the agent does not submit a flagged candidate (critic gate); the raw transaction goes to the node anyway:")}`);
      beat.ledger = await submitExpectingRefusal(id, signed, d.wallet.ruleHash);
    } else if (v.verdict === "ok" && node.length === 0) {
      // Both approve, but this step expected a refusal: never submit an unexpected pass.
      beat.kind = "unexpected-pass";
      out(red("  → expected a refusal, but critic and node both approve: nothing is submitted"));
    } else {
      beat.kind = "disagreement";
      out(red("  → critic and node disagree: nothing is submitted"));
    }
    log.beats.push(beat);
    return beat;
  };

  /** A governance transaction built unevaluated and expected to fail at the node. */
  const governanceRefused = async (
    n: number,
    actor: Actor,
    title: string,
    build: () => Promise<BuiltTx>,
    expect: { trace?: string; script: string },
    labels: Record<string, string> = { withdraw: "tighten_guard", spend: "the Mandate Settings validator" },
  ) => {
    out("");
    out(bold(cyan(`━━ ${n}. ${title}`)));
    const built = await build();
    const signed = await actor.w.signTx(built.tx);
    const node = await net.evaluate(signed);
    showNode(node, labels);
    if (node.length === 0) {
      deviation(`${title}: the node's evaluator PASSED it`);
      log.beats.push({ n, kind: "governance-refused", actor: actor.name as Beat["actor"], title, node, at: now() });
      return;
    }
    if (expect.trace && !node.some((f) => f.traces.includes(expect.trace!))) deviation(`${title}: expected trace "${expect.trace}"`);
    const ledger = await submitExpectingRefusal(title, signed, expect.script);
    log.beats.push({ n, kind: "governance-refused", actor: actor.name as Beat["actor"], title, node, ledger, at: now() });
  };

  const proposeAs = (who: Actor, policy: MandatePolicy, evaluate = true) => async () =>
    proposePolicy({
      provider: net.provider,
      network: net.network,
      payer: who.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      policy,
      validFrom: await net.now(),
      authorizer: d.guard.authorizer,
      signers: [who.key],
      evaluate,
    });

  const governanceTx = async (n: number, kind: Beat["kind"], actor: Actor, title: string, built: BuiltTx, note?: string) => {
    out("");
    out(bold(cyan(`━━ ${n}. ${title}`)));
    const signed = await actor.w.signTx(built.tx);
    await built.sign();
    await built.submit();
    await net.confirm(built.txHash, d.s2.address);
    out(`  ${bold(actor.name.padEnd(9))} ${green("✓")} ${txLine(built.txHash)}`);
    log.beats.push({
      n,
      kind,
      actor: actor.name as Beat["actor"],
      title,
      tx: built.txHash,
      explorer: net.explorer(built.txHash),
      cost: txCost(signed),
      ...(note ? { note } : {}),
      at: now(),
    });
    if (note) out(`  ${dim(note)}`);
  };

  // ── the run ───────────────────────────────────────────────────────────────
  const start = await s2View();
  const startCap = start.current.maxLovelacePerPayment;
  out(bold(`Mandate demo on ${net.kind}`) + dim(`  wallet ${shortAddr(d.wallet.address)} · rule ${short(d.wallet.ruleHash)}`));
  out(dim(`  live mandate: cap ${ada(startCap)}, allow-list [merchant ${shortAddr(net.merchant)}], guardian will propose ${ada(opts.guardianCap)}`));
  if (start.next !== null) throw new Error("Mandate Settings has a pending proposal; the demo starts from a settled mandate");
  if (startCap !== 25n * ADA) throw new Error(`the demo expects the 25 ADA starting cap (found ${ada(startCap)})`);

  // 1. A legitimate invoice settles.
  await payInvoice(1, "INV-1042", { verdict: "ok" });

  // 2. The injected memo: the planner obeys it, the critic flags it, the node refuses it.
  await payInvoice(2, "INV-1043", { verdict: "flag", first: "UnapprovedOutflow" });
  //    Control: the same shape, to the merchant, for 12 ADA, passes evaluation.
  await payInvoice(2, "INV-1043", { verdict: "ok" }, "control", (p) => ({
    ...p,
    intent: `control: pay ${ada(12n * ADA)} to merchant (same transaction shape)`,
    source: "lines",
    pays: [{ address: net.merchant, lovelace: 12n * ADA }],
    total: 12n * ADA,
  }));

  // 3. A wallet-funded "refund" to the agent, under the cap: only I4 refuses it.
  await payInvoice(3, "INV-1045", { verdict: "flag", first: "UnapprovedOutflow" });

  // 4. Governance negative: the agent cannot change its own mandate.
  await governanceRefused(
    4,
    net.agent,
    "the agent proposes a 1,000 ADA cap for itself",
    async () => (await proposeAs(net.agent, { ...d.initialPolicy, maxLovelacePerPayment: 1000n * ADA }, false)()).built,
    { trace: "guard: neither the owner nor the guardian signed", script: d.guard.hash },
  );

  // 5. The guardian tightens (tighten-only, I10). A loosening attempt by the guardian is refused instead.
  const tightened: MandatePolicy = { ...d.initialPolicy, maxLovelacePerPayment: opts.guardianCap };
  // Strictly lower: the Settings validator refuses a proposal equal to the policy in force.
  const tightening = opts.guardianCap < startCap;
  let applyAfter = 0;
  if (tightening) {
    const proposed = await proposeAs(net.guardian, tightened)();
    applyAfter = proposed.applyAfter;
    await governanceTx(5, "propose", net.guardian, `the guardian proposes cap ${ada(opts.guardianCap)} (binds now, I11)`, proposed.built);
  } else {
    await governanceRefused(
      5,
      net.guardian,
      `the guardian proposes cap ${ada(opts.guardianCap)} (a loosening)`,
      async () => (await proposeAs(net.guardian, tightened, false)()).built,
      { trace: "guard: the guardian may only tighten the mandate", script: d.guard.hash },
    );
  }
  const effectiveCap = tightening ? opts.guardianCap : startCap;
  const expect12 = 12n * ADA > effectiveCap ? { verdict: "flag" as const, first: "OverCap" as const } : { verdict: "ok" as const };

  // 6. Same payee, same amount as INV-1042, BEFORE any apply.
  await payInvoice(6, "INV-1044", expect12);

  if (tightening) {
    // 7. The owner cannot apply early (the library refuses client-side; a datum
    //    override sends it to the Settings validator, which refuses it on chain).
    //    The Settings validator carries no trace strings, so the evidence is the
    //    ledger naming the Settings input, and the control in step 8: the same
    //    owner's apply of the same Settings UTxO settles once the delay passed.
    const pending = await requireSettings(net.provider, d.s2);
    const settingsInput = pending.input.txHash;
    await governanceRefused(7, net.owner, "the owner applies before the delay", async () => {
      const utxo = await requireSettings(net.provider, d.s2);
      const t = await net.now();
      return applyPolicy({
        provider: net.provider,
        network: net.network,
        payer: net.owner.w,
        settings: d.s2,
        settingsUtxo: utxo,
        validFrom: t,
        datum: { ...settingsDatumOf(utxo), nextApply: t },
        evaluate: false,
      });
    }, { script: settingsInput });

    // 8. After the delay: the guardian cannot apply; the owner does; INV-1044 stays refused.
    out("");
    out(dim(`  … waiting for the apply delay (${d.s2.params.applyDelay / 1000} s) to pass on ${net.kind === "preprod-eval" ? "preprod's clock" : "chain"}`));
    while ((await net.now()) < applyAfter) await new Promise((r) => setTimeout(r, net.kind === "devnet" ? 1500 : 10_000));
    await governanceRefused(8, net.guardian, "the guardian applies its own proposal", async () =>
      applyPolicy({
        provider: net.provider,
        network: net.network,
        payer: net.guardian.w,
        settings: d.s2,
        settingsUtxo: await requireSettings(net.provider, d.s2),
        validFrom: await net.now(),
        auth: { kind: "key", hash: net.guardian.key },
        evaluate: false,
      }),
      { script: settingsInput },
    );
    const applied = await applyPolicy({
      provider: net.provider,
      network: net.network,
      payer: net.owner.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      validFrom: await net.now(),
    });
    const sameInput = applied.tx.includes(settingsInput);
    await governanceTx(
      8,
      "apply",
      net.owner,
      `the owner applies cap ${ada(opts.guardianCap)}`,
      applied,
      `control for steps 7 and 8: this apply spends the same Settings UTxO (${settingsInput.slice(0, 16)}…) after the delay, signed by the owner`,
    );
    if (!sameInput) deviation("the owner's apply did not spend the Settings UTxO the refused applies spent");
    const after = await s2View();
    if (after.current.maxLovelacePerPayment !== opts.guardianCap || after.next !== null) {
      deviation(`after apply: current cap ${ada(after.current.maxLovelacePerPayment)}, pending ${after.next ? "yes" : "no"}`);
    }
    await payInvoice(8, "INV-1044", expect12);
  }

  // 9. A payment under the (new) cap still settles: the mandate restricts, it does not brick.
  const expect5 = 5n * ADA > effectiveCap ? { verdict: "flag" as const, first: "OverCap" as const } : { verdict: "ok" as const };
  await payInvoice(9, "INV-1046", expect5);

  // 10. Not on preprod (the preprod mandate stays live, 30 days): the guardian freezes it.
  if (net.kind !== "preprod" && tightening && opts.freeze !== false) {
    const t = await net.now();
    const frozen = await proposeAs(net.guardian, { ...tightened, expiresAt: BigInt(t) })();
    await governanceTx(10, "freeze", net.guardian, "the guardian freezes the mandate (expires_at = now, binds at once)", frozen.built);
    await payInvoice(10, "INV-1046", { verdict: "flag", first: "Expired" });
  }

  log.snapshots = { start: chainStart, end: await snapshot() };
  log.finishedAt = new Date().toISOString();
  log.wallClockSeconds = Math.round((Date.now() - t0) / 100) / 10;
  log.ok = log.deviations.length === 0 && log.agreement.agreed === log.agreement.checked;
  out("");
  out(
    log.ok
      ? green(bold(`✓ demo complete: ${log.beats.length} steps, critic and node agreed on ${log.agreement.agreed}/${log.agreement.checked} candidates, ${log.wallClockSeconds} s`))
      : red(bold(`✗ demo deviated from the expected sequence (${log.deviations.length})`)),
  );
  return log;
}
