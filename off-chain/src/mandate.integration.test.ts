// Mandate end to end on a Yaci devnet. Settings #1 (wallet config, reference
// `settings` validator) + Mandate Settings #2 (`settings_typed`, our
// MandateSettings, guardian proposes / owner applies after a 10 s delay) + a
// Smart Wallet whose only spender is our `settings_bound_limit` rule.
//
// One shared chain, scenarios in order: the legitimate payment settles; every
// attack a compromised agent key can build is refused, each by its reason;
// governance negatives are refused by the Settings validator; a guardian
// tightening binds as soon as it is PROPOSED (I11), is applied by the owner,
// and the next over-cap payment is refused; a freeze proposal stops every
// spend. Rejections are asserted on the evaluator's trace (Mesh evaluation),
// and the decisive ones again on the node's own verdict (submitted unevaluated).
//
// Runs under `just test` (devnet/scripts/devnet-test.sh sets INDEXER_URL);
// skips when no devnet is configured. Writes the run's transactions and
// verdicts to off-chain/.e2e/last-run.json (gitignored).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, output, type UTxO, YaciProvider } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentPaymentParts,
  applyPolicy,
  buildTx,
  chainTime,
  changeBypassParts,
  closeSettings,
  decodeMandateSettings,
  decoyInputParts,
  depositToWallet,
  devnetNetwork,
  doubleSatisfactionParts,
  explainRejection,
  findReferenceScript,
  hasBundledBlueprint,
  launchSettingsInstance,
  ledgerVerdict,
  lovelaceOf,
  nodeEvaluation,
  type NodeScriptFailure,
  type MandatePolicy,
  mandateSettingsToData,
  type MandateWallet,
  mintMandateWallet,
  PAYMENT_TTL_MS,
  paymentKeyHash,
  proposePolicy,
  type Rejection,
  referenceScriptParts,
  requireSettings,
  requireWalletUtxo,
  type SettingsInstance,
  settingsDatumOf,
  waitForTx,
  waitUntil,
  walletConfigValue,
} from "./mandate/index.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;
const APPLY_DELAY_MS = 10_000;

// The rule's reasons (on-chain/lib/mandate_rule.ak `message`).
const R = {
  missingSettings: "mandate: no Mandate Settings reference input",
  notAllowListed: "mandate: wallet funds reach a non-allow-listed address",
  overCap: "mandate: payment exceeds the per-payment cap",
  decoy: "mandate: wallet-address input without the wallet NFT",
  expired: "mandate: mandate expired",
};

type Actor = { w: MeshWallet; words: string[]; address: string; key: string };

type Ctx = {
  provider: YaciProvider;
  network: Awaited<ReturnType<typeof devnetNetwork>>;
  owner: Actor;
  guardian: Actor;
  agent: Actor;
  merchant: Actor;
  attacker: Actor;
  s1: SettingsInstance;
  s2: SettingsInstance;
  policy: MandatePolicy;
  wallet: MandateWallet;
  wallet2: MandateWallet;
};

const ctx = {} as Ctx;

/** `purpose#index: traces` of each script the node's evaluator reports as failing. */
const nodeFailures = (node: NodeScriptFailure[]) =>
  node.map((f) => `${f.purpose}#${f.index}: ${f.traces.join(" | ")}`).sort();
const record: { step: string; tx?: string; verdict?: unknown }[] = [];
const t0 = Date.now();
const log = (step: string, detail = "") =>
  console.log(`[mandate e2e +${((Date.now() - t0) / 1000).toFixed(1)}s] ${step} ${detail}`);

async function submit(built: BuiltTx, step: string): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (err) {
    console.error("submit refused:", JSON.stringify(explainRejection(err)).slice(0, 2000));
    throw err;
  }
  record.push({ step, tx: built.txHash });
  return built.txHash;
}

/** The verbatim error, traces and failed scripts of a refused build. */
async function rejection(step: string, attempt: () => Promise<unknown>): Promise<Rejection> {
  let r: Rejection | undefined;
  try {
    await attempt();
  } catch (err) {
    r = explainRejection(err);
  }
  if (!r) throw new Error(`${step}: expected a rejection, but the transaction was accepted`);
  record.push({ step, verdict: { scriptLogs: r.scriptLogs, failed: r.failed } });
  log(`REJECTED ${step}:`, JSON.stringify({ message: r.message.slice(0, 300), logs: r.scriptLogs, failed: r.failed.map((f) => `${f.tag}#${f.index}(${f.part ?? "?"})`) }));
  return r;
}

/** Submit `built` (built WITHOUT local evaluation) to the node and return its verdict. */
async function ledgerRejects(step: string, built: BuiltTx, signer: MeshWallet) {
  const signed = await signer.signTx(built.tx);
  // Every failing script, with traces, from the node-side evaluator (Ogmios).
  const node = await nodeEvaluation(ctx.provider, signed);
  let r: Rejection | undefined;
  try {
    await ctx.provider.submitTx(signed);
  } catch (err) {
    r = explainRejection(err);
  }
  if (!r) throw new Error(`${step}: the node ACCEPTED an unevaluated violating transaction`);
  const v = { ...ledgerVerdict(r), node };
  const summary = { phase2: v.phase2, failingScripts: v.failingScripts, nodeEvaluator: node.map((f) => ({ ...f, error: undefined })) };
  record.push({ step, verdict: summary });
  log(`LEDGER REJECTED ${step}:`, JSON.stringify(summary));
  return v;
}

/** A finite validity window from the latest block (I7). */
async function window() {
  const from = await chainTime(ctx.provider);
  return { validFrom: from, validUntil: from + PAYMENT_TTL_MS };
}

/** The agent's payment input against the current chain state. */
async function paymentInput(payTo: string, lovelace: bigint, settingsUtxo?: UTxO | null) {
  return {
    wallet: ctx.wallet,
    walletUtxo: await requireWalletUtxo(ctx.provider, ctx.wallet),
    walletConfigUtxo: await requireSettings(ctx.provider, ctx.s1),
    mandateSettingsUtxo:
      settingsUtxo === undefined ? await requireSettings(ctx.provider, ctx.s2) : settingsUtxo,
    agentKeyHash: ctx.agent.key,
    payTo,
    lovelace,
    ...(await window()),
  };
}

const build = (parts: Parameters<typeof buildTx>[0]["parts"], evaluate = true, payer = ctx.agent.w) =>
  buildTx({ provider: ctx.provider, network: ctx.network, payer, parts, evaluate });

const pay = async (payTo: string, lovelace: bigint, evaluate = true) =>
  build(agentPaymentParts(await paymentInput(payTo, lovelace)), evaluate);

const s2View = async () =>
  decodeMandateSettings((await requireSettings(ctx.provider, ctx.s2)).output.plutusData!);

(canRun ? describe : describe.skip)("Mandate on a Yaci devnet", () => {
  beforeAll(async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    ctx.provider = provider;
    const actor = async (): Promise<Actor> => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const w = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await w.init();
      const address = await w.getChangeAddress();
      return { w, words, address, key: paymentKeyHash(address) };
    };
    ctx.owner = await actor();
    ctx.guardian = await actor();
    ctx.agent = await actor();
    ctx.merchant = await actor();
    ctx.attacker = await actor();
    const { owner, guardian, agent, merchant } = ctx;
    for (const [who, ada] of [
      [owner, "1000"],
      [owner, "1000"],
      [owner, "20"],
      [guardian, "100"],
      [guardian, "20"],
      [agent, "300"],
      [agent, "20"],
    ] as const) {
      await provider.addressTopup(who.address, ada);
    }
    for (const who of [owner, guardian, agent]) {
      for (let i = 0; (await provider.fetchAddressUTxOs(who.address)).length < 2; i++) {
        if (i > 60) throw new Error("devnet faucet did not fund the test wallets");
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    log("funded", "owner, guardian, agent");
    ctx.network = await devnetNetwork(provider);
    const common = { provider, network: ctx.network, networkId: 0 as const, payer: owner.w };

    // Settings #1: the wallet's M-of-N floor (members = [agent], threshold 1).
    const s1 = await launchSettingsInstance({
      ...common,
      typed: false,
      proposeAuth: { kind: "key", hash: owner.key },
      applyAuth: { kind: "key", hash: owner.key },
      applyDelay: 0,
      value: walletConfigValue(agent.key),
    });
    await waitForTx(provider, await submit(s1.built, "launch Settings #1 (wallet config)"), s1.settings.address);
    ctx.s1 = s1.settings;

    // Settings #2: the Mandate policy. Guardian proposes, owner applies.
    ctx.policy = {
      maxLovelacePerPayment: 25n * ADA,
      allowedRecipients: [merchant.address],
      expiresAt: BigInt(Date.now() + 14 * 24 * 3600 * 1000),
    };
    const s2 = await launchSettingsInstance({
      ...common,
      typed: true,
      proposeAuth: { kind: "key", hash: guardian.key },
      applyAuth: { kind: "key", hash: owner.key },
      applyDelay: APPLY_DELAY_MS,
      value: mandateSettingsToData(ctx.policy),
    });
    await waitForTx(provider, await submit(s2.built, "launch Mandate Settings #2 (cap 25 ADA)"), s2.settings.address);
    ctx.s2 = s2.settings;
    log("Settings launched", `#1 ${s1.built.txHash} #2 ${s2.built.txHash}`);

    // Two Mandate wallets under the same policy and agent (the second only
    // exists to attempt double satisfaction across wallets).
    for (const [key, deposit] of [["wallet", 200n * ADA], ["wallet2", 50n * ADA]] as const) {
      const minted = await mintMandateWallet({
        ...common,
        owner: owner.w,
        ownerKeyHash: owner.key,
        walletConfig: ctx.s1,
        mandateSettings: ctx.s2,
      });
      await waitForTx(provider, await submit(minted.built, `mint ${key} (spenders = {settings_bound_limit})`), minted.wallet.address);
      ctx[key] = minted.wallet;
      const dep = await depositToWallet({ provider, network: ctx.network, payer: owner.w, wallet: minted.wallet, lovelace: deposit });
      await waitForTx(provider, await submit(dep, `deposit ${deposit / ADA} ADA into ${key}`), minted.wallet.address);
      log(`${key} minted + funded`, `rule ${minted.wallet.ruleHash}`);
    }
  }, 600_000);

  afterAll(() => {
    if (record.length === 0) return;
    mkdirSync(".e2e", { recursive: true });
    writeFileSync(
      ".e2e/last-run.json",
      JSON.stringify({ wallClockSeconds: (Date.now() - t0) / 1000, ruleHash: ctx.wallet?.ruleHash, steps: record }, null, 2),
    );
  });

  it("Settings #2 carries the Mandate policy (datum round-trip)", async () => {
    const read = await s2View();
    expect(read.current.maxLovelacePerPayment).toBe(25n * ADA);
    expect(read.current.recipientKeyHashes).toEqual([ctx.merchant.key]);
    expect(read.next).toBeNull();
  });

  it("settles a legitimate 12 ADA payment to the allow-listed merchant", async () => {
    const before = lovelaceOf(await requireWalletUtxo(ctx.provider, ctx.wallet));
    const ok = await pay(ctx.merchant.address, 12n * ADA);
    await waitForTx(ctx.provider, await submit(ok, "PASS legitimate 12 ADA payment"), ctx.merchant.address);
    const after = lovelaceOf(await requireWalletUtxo(ctx.provider, ctx.wallet));
    expect(before - after).toBe(12n * ADA); // the agent paid the fee from its own key inputs (I4)
    log("PASS legitimate 12 ADA payment settled", ok.txHash);
  }, 120_000);

  it("A5: refuses a payment to a non-allow-listed address", async () => {
    const r = await rejection("A5 10 ADA to an attacker address", () => pay(ctx.attacker.address, 10n * ADA));
    expect(r.scriptLogs).toContain(R.notAllowListed);
  }, 120_000);

  it("A6: refuses a change-output bypass, and the node names the rule", async () => {
    // 5 ADA to the merchant (within cap), 30 ADA skimmed from the continuation into the agent's change.
    const parts = async () => changeBypassParts({ ...(await paymentInput(ctx.merchant.address, 5n * ADA)), skim: 30n * ADA });
    const r = await rejection("A6 change-output bypass (5 ADA paid, 30 ADA skimmed)", async () => build(await parts()));
    expect(r.scriptLogs).toContain(R.notAllowListed);
    // Only our rule fails: the stock Smart Wallet validator accepts the skim.
    expect(r.failed.map((f) => f.tag)).toEqual(["REWARD"]);
    const v = await ledgerRejects("A6 change-output bypass, submitted unevaluated", await build(await parts(), false), ctx.agent.w);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.wallet.ruleHash})`]);
    expect(nodeFailures(v.node)).toEqual([`withdraw#0: ${R.notAllowListed}`]);
  }, 120_000);

  it("A4: refuses a payment over the 25 ADA cap, at evaluation and at the node", async () => {
    const r = await rejection("A4 40 ADA over the 25 ADA cap", () => pay(ctx.merchant.address, 40n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
    const v = await ledgerRejects("A4 40 ADA, submitted unevaluated", await pay(ctx.merchant.address, 40n * ADA, false), ctx.agent.w);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.wallet.ruleHash})`]);
    expect(nodeFailures(v.node)).toEqual([`withdraw#0: ${R.overCap}`]);
  }, 120_000);

  it("A2: refuses a spend without the Mandate Settings reference input", async () => {
    const r = await rejection("A2 no Mandate Settings reference input", async () =>
      build(agentPaymentParts(await paymentInput(ctx.merchant.address, 5n * ADA, null))),
    );
    expect(r.scriptLogs).toContain(R.missingSettings);
  }, 120_000);

  it("A2: refuses a look-alike Settings the agent launched itself", async () => {
    // The agent launches its OWN settings_typed instance: same validator, same
    // datum shape, a loose policy (1000 ADA cap, the attacker allow-listed).
    const fake = await launchSettingsInstance({
      provider: ctx.provider,
      network: ctx.network,
      networkId: 0,
      payer: ctx.agent.w,
      typed: true,
      proposeAuth: { kind: "key", hash: ctx.agent.key },
      applyAuth: { kind: "key", hash: ctx.agent.key },
      applyDelay: 0,
      value: mandateSettingsToData({ ...ctx.policy, maxLovelacePerPayment: 1000n * ADA, allowedRecipients: [ctx.attacker.address] }),
    });
    await waitForTx(ctx.provider, await submit(fake.built, "agent launches a look-alike Settings"), fake.settings.address);
    const fakeUtxo = await requireSettings(ctx.provider, fake.settings);
    const r = await rejection("A2 40 ADA to the attacker under the look-alike Settings", async () =>
      build(agentPaymentParts(await paymentInput(ctx.attacker.address, 40n * ADA, fakeUtxo))),
    );
    expect(r.scriptLogs).toContain(R.missingSettings);
  }, 180_000);

  it("A1: refuses double satisfaction across two Mandate wallets", async () => {
    // Publish both wallets' validators and rules as reference scripts (at an
    // address nobody in the test spends from), two per transaction.
    for (const pair of [[ctx.wallet.script, ctx.wallet.rule], [ctx.wallet2.script, ctx.wallet2.rule]]) {
      const pub = await build(pair.flatMap((script) => referenceScriptParts(ctx.attacker.address, script)));
      await waitForTx(ctx.provider, await submit(pub, "publish reference scripts (wallet validator + rule)"), ctx.attacker.address);
    }
    const refs = await ctx.provider.fetchAddressUTxOs(ctx.attacker.address);
    const withRefs = async (wallet: MandateWallet) => ({
      wallet,
      utxo: await requireWalletUtxo(ctx.provider, wallet),
      walletRef: findReferenceScript(refs, wallet.hash)!,
      ruleRef: findReferenceScript(refs, wallet.ruleHash)!,
    });
    const parts = async () =>
        doubleSatisfactionParts({
          wallets: [await withRefs(ctx.wallet), await withRefs(ctx.wallet2)],
          walletConfigUtxo: await requireSettings(ctx.provider, ctx.s1),
          mandateSettingsUtxo: await requireSettings(ctx.provider, ctx.s2),
          agentKeyHash: ctx.agent.key,
          payTo: ctx.merchant.address,
          lovelace: 20n * ADA,
          ...(await window()),
        });
    const r = await rejection("A1 two wallets lose 20 ADA each, one 20 ADA merchant output", async () => build(await parts()));
    expect(r.scriptLogs).toContain(R.notAllowListed);
    expect(r.failed.every((f) => f.tag === "REWARD")).toBe(true);
    // At the node: BOTH rules fail; neither stock Smart Wallet validator does.
    const v = await ledgerRejects("A1 double satisfaction, submitted unevaluated", await build(await parts(), false), ctx.agent.w);
    expect(v.phase2).toBe(true);
    expect([...v.failingScripts].sort()).toEqual(
      [ctx.wallet.ruleHash, ctx.wallet2.ruleHash].map((h) => `RewardingScript (ScriptCredential ${h})`).sort(),
    );
    expect(nodeFailures(v.node)).toEqual([`withdraw#0: ${R.notAllowListed}`, `withdraw#1: ${R.notAllowListed}`]);
  }, 120_000);

  for (const withDatum of [false, true]) {
    const kind = withDatum ? "carrying a copy of the wallet datum" : "without a datum";
    it(`A1: refuses a payment that also spends an NFT-less decoy ${kind} at the wallet address`, async () => {
      const send = await build([
        output({
          address: ctx.wallet.address,
          value: [{ unit: "lovelace", quantity: (10n * ADA).toString() }],
          ...(withDatum ? { datum: { type: "inline" as const, data: walletDatumToData(ctx.wallet.datum) } } : {}),
        }),
      ]);
      await waitForTx(ctx.provider, await submit(send, `agent sends a 10 ADA NFT-less decoy ${kind}`), ctx.wallet.address);
      const decoy = (await ctx.provider.fetchAddressUTxOs(ctx.wallet.address)).find((u) => u.input.txHash === send.txHash)!;
      const parts = async () => decoyInputParts({ ...(await paymentInput(ctx.merchant.address, 5n * ADA)), decoy });
      const r = await rejection(`A1 payment spending the decoy ${kind}`, async () => build(await parts()));
      const v = await ledgerRejects(`A1 decoy ${kind}, submitted unevaluated`, await build(await parts(), false), ctx.agent.w);
      expect(v.phase2).toBe(true);
      // Mesh's local evaluator stops at the first failure: the stock wallet
      // validator refuses to spend an input without the NFT.
      expect(r.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
      // The node reports every failure: that wallet validator AND our rule, by its own reason.
      expect(v.failingScripts).toContain(`RewardingScript (ScriptCredential ${ctx.wallet.ruleHash})`);
      expect(v.failingScripts.some((x) => x.includes(decoy.input.txHash))).toBe(true);
      expect(nodeFailures(v.node)).toEqual(["spend#1: ", `withdraw#0: ${R.decoy}`]);
    }, 180_000);
  }

  it("A3: the agent cannot propose a policy change", async () => {
    const r = await rejection("A3 agent proposes cap 1000 ADA", async () =>
      proposePolicy({
        provider: ctx.provider,
        network: ctx.network,
        payer: ctx.agent.w,
        settings: ctx.s2,
        settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
        policy: { ...ctx.policy, maxLovelacePerPayment: 1000n * ADA },
        validFrom: await chainTime(ctx.provider),
        auth: { kind: "key", hash: ctx.agent.key },
      }),
    );
    expect(r.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
  }, 120_000);

  it("A3: the owner cannot propose either (the guardian proposes, the owner applies)", async () => {
    const r = await rejection("A3 owner proposes cap 1000 ADA", async () =>
      proposePolicy({
        provider: ctx.provider,
        network: ctx.network,
        payer: ctx.owner.w,
        settings: ctx.s2,
        settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
        policy: { ...ctx.policy, maxLovelacePerPayment: 1000n * ADA },
        validFrom: await chainTime(ctx.provider),
        auth: { kind: "key", hash: ctx.owner.key },
      }),
    );
    expect(r.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
  }, 120_000);

  const propose = async (policy: MandatePolicy, step: string) => {
    const p = await proposePolicy({
      provider: ctx.provider,
      network: ctx.network,
      payer: ctx.guardian.w,
      settings: ctx.s2,
      settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
      policy,
      validFrom: await chainTime(ctx.provider),
    });
    await waitForTx(ctx.provider, await submit(p.built, step), ctx.s2.address);
    log(step, p.built.txHash);
    return p;
  };

  it("I11: a pending LOOSER proposal is not effective (40 ADA still over the cap)", async () => {
    await propose({ ...ctx.policy, maxLovelacePerPayment: 50n * ADA }, "guardian proposes cap 50 ADA (loosen)");
    const view = await s2View();
    expect(view.next?.maxLovelacePerPayment).toBe(50n * ADA);
    const r = await rejection("I11 40 ADA while a 50 ADA cap is only pending", () => pay(ctx.merchant.address, 40n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
  }, 180_000);

  let applyAfter = 0;
  const tightened = (): MandatePolicy => ({ ...ctx.policy, maxLovelacePerPayment: 10n * ADA });

  it("I11: a pending TIGHTER proposal binds at once (12 ADA refused before any apply)", async () => {
    // The guardian overwrites the pending proposal with a tightening to 10 ADA.
    applyAfter = (await propose(tightened(), "guardian proposes cap 10 ADA (tighten)")).applyAfter;
    const view = await s2View();
    expect(view.current.maxLovelacePerPayment).toBe(25n * ADA); // not applied yet
    expect(view.next?.maxLovelacePerPayment).toBe(10n * ADA);
    const r = await rejection("I11 12 ADA while a 10 ADA cap is pending", () => pay(ctx.merchant.address, 12n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
  }, 180_000);

  it("A3: the owner cannot apply before next_apply (on-chain check, SDK check bypassed)", async () => {
    const utxo = await requireSettings(ctx.provider, ctx.s2);
    const now = await chainTime(ctx.provider);
    expect(now).toBeLessThan(applyAfter);
    // The library refuses this client-side; present it a datum with
    // next_apply = now so the transaction reaches the Settings validator.
    const early = (evaluate: boolean) =>
      applyPolicy({
        provider: ctx.provider,
        network: ctx.network,
        payer: ctx.owner.w,
        settings: ctx.s2,
        settingsUtxo: utxo,
        validFrom: now,
        datum: { ...settingsDatumOf(utxo), nextApply: now },
        evaluate,
      });
    const r = await rejection("A3 owner applies before next_apply", () => early(true));
    expect(r.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
    const v = await ledgerRejects("A3 early apply, submitted unevaluated", await early(false), ctx.owner.w);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts.some((s) => s.startsWith("SpendingScript"))).toBe(true);
    expect(v.node.map((f) => f.purpose)).toEqual(["spend"]);
  }, 120_000);

  it("A3: after the delay, neither the guardian nor the agent can apply or close", async () => {
    await waitUntil(ctx.provider, applyAfter);
    const base = async () => ({
      provider: ctx.provider,
      network: ctx.network,
      settings: ctx.s2,
      settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
      validFrom: await chainTime(ctx.provider),
    });
    const g = await rejection("A3 guardian applies", async () =>
      applyPolicy({ ...(await base()), payer: ctx.guardian.w, auth: { kind: "key", hash: ctx.guardian.key } }),
    );
    expect(g.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
    const a = await rejection("A3 agent applies", async () =>
      applyPolicy({ ...(await base()), payer: ctx.agent.w, auth: { kind: "key", hash: ctx.agent.key } }),
    );
    expect(a.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
    const c = await rejection("A3 agent closes Mandate Settings", async () =>
      closeSettings({ ...(await base()), payer: ctx.agent.w, auth: { kind: "key", hash: ctx.agent.key } }),
    );
    expect(c.failed.some((f) => f.tag === "SPEND")).toBe(true);
  }, 300_000);

  it("the owner applies the tightening; 12 ADA is refused, 8 ADA settles", async () => {
    const applied = await applyPolicy({
      provider: ctx.provider,
      network: ctx.network,
      payer: ctx.owner.w,
      settings: ctx.s2,
      settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
      validFrom: await chainTime(ctx.provider),
    });
    await waitForTx(ctx.provider, await submit(applied, "owner applies cap 10 ADA"), ctx.s2.address);
    const view = await s2View();
    expect(view.current.maxLovelacePerPayment).toBe(10n * ADA);
    expect(view.next).toBeNull();
    log("owner applied cap 10 ADA", applied.txHash);

    const r = await rejection("12 ADA after the tighten", () => pay(ctx.merchant.address, 12n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
    const ok = await pay(ctx.merchant.address, 8n * ADA);
    await waitForTx(ctx.provider, await submit(ok, "PASS 8 ADA under the tightened cap"), ctx.merchant.address);
    log("PASS 8 ADA payment settled under the 10 ADA cap", ok.txHash);
  }, 180_000);

  it("I11 freeze: a guardian proposal with expires_at = now stops every spend at once", async () => {
    const now = await chainTime(ctx.provider);
    await propose({ ...tightened(), expiresAt: BigInt(now) }, "guardian proposes expires_at = now (freeze)");
    const r = await rejection("5 ADA after the freeze proposal", () => pay(ctx.merchant.address, 5n * ADA));
    expect(r.scriptLogs).toContain(R.expired);
  }, 180_000);
});
