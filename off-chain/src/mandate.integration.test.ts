// Mandate end to end on a Yaci devnet. Settings #1 (wallet config, reference
// `settings` validator) + Mandate Settings #2 (`settings_typed`, our
// MandateSettings; propose_auth = our `tighten_guard` script: the guardian may
// only tighten, the owner may propose anything; the owner applies after a 10 s
// delay) + a Smart Wallet whose only spender is our `settings_bound_limit` rule.
//
// One shared chain, scenarios in order: the legitimate payment settles; every
// attack a compromised agent key can build is refused, each by its reason;
// governance negatives are refused by the guard or the Settings validator; a
// guardian loosening is refused (I10); a guardian tightening binds as soon as
// it is PROPOSED (I11), is applied by the owner, and the next over-cap payment
// is refused; a guardian freeze stops every spend, the guardian cannot undo
// it, the owner lifts it at once. Rejections are asserted on the evaluator's trace (Mesh evaluation),
// and the decisive ones again on the node's own verdict (submitted unevaluated).
//
// Runs under `just test` (devnet/scripts/devnet-test.sh sets INDEXER_URL);
// skips when no devnet is configured. Writes the run's transactions and
// verdicts to off-chain/.e2e/last-run.json (gitignored).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, mint, output, resolveNativeScriptHash, type UTxO, YaciProvider } from "@meshsdk/core";
import { walletDatumToData, walletDepositParts } from "@contracts-library/meshjs";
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
  periodStateOf,
  proposePolicy,
  type Rejection,
  referenceScriptParts,
  requireSettings,
  requireWalletUtxo,
  registerTightenGuard,
  type SettingsInstance,
  type TightenGuard,
  tightenGuard,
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
  guardUnsigned: "guard: neither the owner nor the guardian signed",
  guardLoosens: "guard: the guardian may only tighten the mandate",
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
  guard: TightenGuard;
  s1: SettingsInstance;
  s2: SettingsInstance;
  policy: MandatePolicy;
  wallet: MandateWallet;
  wallet2: MandateWallet;
};

const ctx = {} as Ctx;

/** `purpose: traces` of each script the node's evaluator reports as failing
 * (redeemer indexes follow the ledger's input order, i.e. tx-hash order). */
const nodeFailures = (node: NodeScriptFailure[]) =>
  node.map((f) => `${f.purpose}: ${f.traces.join(" | ")}`).sort();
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

    // I10: the tighten-only guard is Mandate Settings' propose_auth; register
    // its stake credential so it can run as a withdraw-0.
    ctx.guard = tightenGuard({ guardianKeyHash: guardian.key, ownerKeyHash: owner.key });
    const reg = await registerTightenGuard({ provider, network: ctx.network, payer: owner.w, guard: ctx.guard });
    await submit(reg, "register the tighten_guard stake credential");
    await waitForTx(provider, reg.txHash);

    // Settings #2: the Mandate policy. Proposals go through the guard (the
    // guardian may only tighten; the owner may propose anything); the owner
    // applies after the delay.
    ctx.policy = {
      maxLovelacePerPayment: 25n * ADA,
      allowedRecipients: [merchant.address],
      expiresAt: BigInt(Date.now() + 14 * 24 * 3600 * 1000),
    };
    const s2 = await launchSettingsInstance({
      ...common,
      typed: true,
      proposeAuth: ctx.guard.credential,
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
      await waitForTx(provider, await submit(minted.built, `mint ${key} (spenders = {settings_bound_limit}, depositors = {asset_deposit_allow_list []})`), minted.wallet.address);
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
    // 5 ADA to the merchant, 15 ADA skimmed from the continuation into the
    // agent's change: the wallet's net outflow (20 ADA) stays under the 25 ADA
    // cap, so only recipient conservation (I4) can refuse it.
    const parts = async () => changeBypassParts({ ...(await paymentInput(ctx.merchant.address, 5n * ADA)), skim: 15n * ADA });
    const r = await rejection("A6 change-output bypass (5 ADA paid, 15 ADA skimmed, 20 ADA net under the cap)", async () => build(await parts()));
    expect(r.scriptLogs).toContain(R.notAllowListed);
    // Only our rule fails: the stock Smart Wallet validator accepts the skim.
    expect(r.failed.map((f) => f.tag)).toEqual(["REWARD"]);
    const v = await ledgerRejects("A6 change-output bypass, submitted unevaluated", await build(await parts(), false), ctx.agent.w);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.wallet.ruleHash})`]);
    expect(nodeFailures(v.node)).toEqual([`withdraw: ${R.notAllowListed}`]);
  }, 120_000);

  it("A4: refuses a payment over the 25 ADA cap, at evaluation and at the node", async () => {
    const r = await rejection("A4 40 ADA over the 25 ADA cap", () => pay(ctx.merchant.address, 40n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
    const v = await ledgerRejects("A4 40 ADA, submitted unevaluated", await pay(ctx.merchant.address, 40n * ADA, false), ctx.agent.w);
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.wallet.ruleHash})`]);
    expect(nodeFailures(v.node)).toEqual([`withdraw: ${R.overCap}`]);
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
    expect(nodeFailures(v.node)).toEqual([`withdraw: ${R.notAllowListed}`, `withdraw: ${R.notAllowListed}`]);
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
      expect(nodeFailures(v.node)).toEqual(["spend: ", `withdraw: ${R.decoy}`]);
    }, 180_000);
  }

  /** A proposal through the guard, signed by `who`. */
  const proposeAs = async (who: Actor, policy: MandatePolicy, evaluate = true) =>
    proposePolicy({
      provider: ctx.provider,
      network: ctx.network,
      payer: who.w,
      settings: ctx.s2,
      settingsUtxo: await requireSettings(ctx.provider, ctx.s2),
      policy,
      validFrom: await chainTime(ctx.provider),
      authorizer: ctx.guard.authorizer,
      signers: [who.key],
      evaluate,
    });

  const propose = async (who: Actor, policy: MandatePolicy, step: string) => {
    const p = await proposeAs(who, policy);
    await waitForTx(ctx.provider, await submit(p.built, step), ctx.s2.address);
    log(step, p.built.txHash);
    return p;
  };

  it("A3: the agent cannot propose a policy change (guard and Settings both refuse)", async () => {
    const r = await rejection("A3 agent proposes cap 1000 ADA through the guard", () =>
      proposeAs(ctx.agent, { ...ctx.policy, maxLovelacePerPayment: 1000n * ADA }),
    );
    expect(r.scriptLogs).toContain(R.guardUnsigned);
    // Presenting its own key as propose_auth instead: the Settings validator refuses.
    const k = await rejection("A3 agent proposes with its own key as propose_auth", async () =>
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
    expect(k.failed.map((f) => `${f.tag}:${f.part}`)).toEqual(["SPEND:spend"]);
  }, 120_000);

  it("I10 (A11): the guardian cannot loosen the mandate, at evaluation and at the node", async () => {
    const looser = { ...ctx.policy, maxLovelacePerPayment: 30n * ADA };
    const r = await rejection("A11 guardian proposes cap 30 ADA (looser)", () => proposeAs(ctx.guardian, looser));
    expect(r.scriptLogs).toContain(R.guardLoosens);
    const v = await ledgerRejects(
      "A11 guardian loosening, submitted unevaluated",
      (await proposeAs(ctx.guardian, looser, false)).built,
      ctx.guardian.w,
    );
    expect(v.phase2).toBe(true);
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.guard.hash})`]);
    expect(nodeFailures(v.node)).toEqual([`withdraw: ${R.guardLoosens}`]);
  }, 120_000);

  it("I11: an owner-proposed LOOSER cap is pending but not effective (40 ADA still refused)", async () => {
    await propose(ctx.owner, { ...ctx.policy, maxLovelacePerPayment: 50n * ADA }, "owner proposes cap 50 ADA (loosen)");
    const view = await s2View();
    expect(view.next?.maxLovelacePerPayment).toBe(50n * ADA);
    const r = await rejection("I11 40 ADA while a 50 ADA cap is only pending", () => pay(ctx.merchant.address, 40n * ADA));
    expect(r.scriptLogs).toContain(R.overCap);
  }, 180_000);

  let applyAfter = 0;
  const tightened = (): MandatePolicy => ({ ...ctx.policy, maxLovelacePerPayment: 10n * ADA });

  it("I11: a guardian TIGHTENING binds at once (12 ADA refused before any apply)", async () => {
    // The guardian overwrites the owner's pending proposal with 10 ADA.
    applyAfter = (await propose(ctx.guardian, tightened(), "guardian proposes cap 10 ADA (tighten)")).applyAfter;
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
    const gc = await rejection("A3 guardian closes Mandate Settings", async () =>
      closeSettings({ ...(await base()), payer: ctx.guardian.w, auth: { kind: "key", hash: ctx.guardian.key } }),
    );
    expect(gc.failed.some((f) => f.tag === "SPEND")).toBe(true);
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
    await propose(ctx.guardian, { ...tightened(), expiresAt: BigInt(now) }, "guardian proposes expires_at = now (freeze)");
    const r = await rejection("5 ADA after the freeze proposal", () => pay(ctx.merchant.address, 5n * ADA));
    expect(r.scriptLogs).toContain(R.expired);
  }, 180_000);

  it("I10: a guardian key cannot undo its own freeze", async () => {
    const r = await rejection("A11 guardian re-proposes the old expiry over its freeze", () =>
      proposeAs(ctx.guardian, { ...tightened(), maxLovelacePerPayment: 9n * ADA }),
    );
    expect(r.scriptLogs).toContain(R.guardLoosens);
  }, 120_000);

  it("I10: the owner lifts the freeze at once by overwriting it; 8 ADA settles again", async () => {
    // The owner's proposal must differ from `current`: cap + 1 lovelace. The
    // policy in force is the stricter of the two, i.e. `current` (10 ADA).
    await propose(
      ctx.owner,
      { ...tightened(), maxLovelacePerPayment: 10n * ADA + 1n },
      "owner overwrites the freeze (current policy, cap + 1 lovelace)",
    );
    const ok = await pay(ctx.merchant.address, 8n * ADA);
    await waitForTx(ctx.provider, await submit(ok, "PASS 8 ADA after the owner lifted the freeze"), ctx.merchant.address);
    log("PASS 8 ADA payment settled after the owner lifted the freeze", ok.txHash);
  }, 180_000);

  it("stacked with the stock period limit: small payments under the cap are bounded in total", async () => {
    // A third wallet whose `spenders` = { settings_bound_limit, the library's
    // stock lovelace_spending_period_limit (20 ADA per day) }. Mandate bounds
    // each payment (10 ADA cap now), the period limit bounds their sum.
    // The period is one UTC day; three payments must fall in the same one.
    // Near midnight, wait for the new day rather than straddle it.
    const toMidnight = 86_400_000 - (Date.now() % 86_400_000);
    if (toMidnight < 180_000) await new Promise((r) => setTimeout(r, toMidnight + 5_000));
    const common = { provider: ctx.provider, network: ctx.network, networkId: 0 as const };
    const minted = await mintMandateWallet({
      ...common,
      owner: ctx.owner.w,
      ownerKeyHash: ctx.owner.key,
      walletConfig: ctx.s1,
      mandateSettings: ctx.s2,
      periodLimit: { interval: 86_400_000, maxSpend: 20_000_000 },
      // Registering the rule, the period limit AND the deposit guard inline in
      // one mint is 18,824 bytes, over the 16,384-byte limit (measured); this
      // composition test leaves the guard out (reference scripts would fit it).
      depositGuard: false,
    });
    const stacked = minted.wallet;
    await waitForTx(ctx.provider, await submit(minted.built, "mint a stacked wallet (spenders = {settings_bound_limit, lovelace_spending_period_limit 20 ADA/day})"), stacked.address);
    const dep = await depositToWallet({ ...common, payer: ctx.owner.w, wallet: stacked, lovelace: 60n * ADA });
    await waitForTx(ctx.provider, await submit(dep, "deposit 60 ADA into the stacked wallet"), stacked.address);
    log("stacked wallet minted + funded", `rule ${stacked.ruleHash} period ${stacked.period!.hash}`);

    const stackedInput = async (lovelace: bigint) => ({
      wallet: stacked,
      walletUtxo: await requireWalletUtxo(ctx.provider, stacked),
      walletConfigUtxo: await requireSettings(ctx.provider, ctx.s1),
      mandateSettingsUtxo: await requireSettings(ctx.provider, ctx.s2),
      agentKeyHash: ctx.agent.key,
      payTo: ctx.merchant.address,
      lovelace,
      ...(await window()),
    });
    for (const n of [1, 2]) {
      const ok = await build(agentPaymentParts(await stackedInput(8n * ADA)));
      await waitForTx(ctx.provider, await submit(ok, `PASS stacked payment ${n}: 8 ADA (day total ${8 * n} ADA)`), stacked.address);
    }
    const state = periodStateOf(stacked, await requireWalletUtxo(ctx.provider, stacked))!;
    expect(state.accSpend).toBe(16_000_000);
    log("two 8 ADA stacked payments settled", JSON.stringify(state));

    // A third 8 ADA payment is under Mandate's 10 ADA cap but takes the day to 24 ADA.
    const r = await rejection("stacked payment 3: 8 ADA (day total 24 > 20 ADA)", async () =>
      build(agentPaymentParts(await stackedInput(8n * ADA))),
    );
    expect(r.failed.every((f) => f.tag === "REWARD")).toBe(true);
    const v = await ledgerRejects(
      "stacked payment 3 submitted unevaluated",
      await build(agentPaymentParts(await stackedInput(8n * ADA)), false),
      ctx.agent.w,
    );
    expect(v.phase2).toBe(true);
    // Only the period limit fails at the node: Mandate's rule approves the same tx.
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${stacked.period!.hash})`]);
    expect(v.failingScripts.join()).not.toContain(stacked.ruleHash);
    // Over Mandate's cap the rule still refuses on a stacked wallet. The day's
    // budget is nearly spent too, so both scripts fail: the node lists every
    // failing script, and the rule is one of them with its own reason.
    const view = await s2View();
    const cap = [view.current, view.next]
      .flatMap((p) => (p ? [p.maxLovelacePerPayment] : []))
      .reduce((a, b) => (a < b ? a : b));
    const v2 = await ledgerRejects(
      `stacked ${(cap + ADA) / ADA} ADA over the ${cap / ADA} ADA cap, submitted unevaluated`,
      await build(agentPaymentParts(await stackedInput(cap + ADA)), false),
      ctx.agent.w,
    );
    expect(v2.failingScripts).toContain(`RewardingScript (ScriptCredential ${stacked.ruleHash})`);
    expect(nodeFailures(v2.node)).toContain(`withdraw: ${R.overCap}`);
  }, 480_000);

  it("deposit guard: anyone may add ADA, nobody may stuff the wallet with tokens", async () => {
    // docs/INVARIANTS.md "Token security": the wallet's only depositor is the
    // library's asset_deposit_allow_list with an empty list. A key that is
    // neither owner nor member can still add ADA (value only grows), but a
    // deposit carrying any native asset is refused by the guard.
    await ctx.provider.addressTopup(ctx.attacker.address, "20");
    for (let i = 0; (await ctx.provider.fetchAddressUTxOs(ctx.attacker.address)).length === 0; i++) {
      if (i > 60) throw new Error("devnet faucet did not fund the attacker key");
      await new Promise((r) => setTimeout(r, 1000));
    }
    const before = lovelaceOf(await requireWalletUtxo(ctx.provider, ctx.wallet));
    const dep = await depositToWallet({ provider: ctx.provider, network: ctx.network, payer: ctx.attacker.w, wallet: ctx.wallet, lovelace: 1n * ADA });
    await waitForTx(ctx.provider, await submit(dep, "a non-member key deposits 1 ADA into the wallet"), ctx.wallet.address);
    expect(lovelaceOf(await requireWalletUtxo(ctx.provider, ctx.wallet))).toBe(before + 1n * ADA);

    // The attacker mints 1,000 units of a dust token and deposits them with 2 ADA.
    const dustScript = { type: "sig" as const, keyHash: ctx.attacker.key };
    const dustPolicy = resolveNativeScriptHash(dustScript);
    const dustName = "64757374"; // "dust"
    const stuffParts = async () => [
      mint.native({ script: dustScript, assets: { [dustName]: 1000n } }),
      walletDepositParts({
        script: ctx.wallet.script,
        walletUtxo: await requireWalletUtxo(ctx.provider, ctx.wallet),
        datum: ctx.wallet.datum,
        deposit: [
          { unit: "lovelace", quantity: (2n * ADA).toString() },
          { unit: dustPolicy + dustName, quantity: "1000" },
        ],
        depositorScripts: [ctx.wallet.depositGuard!],
      }),
    ];
    const r = await rejection("dust deposit: 1,000 minted tokens into the wallet", async () =>
      build(await stuffParts(), true, ctx.attacker.w),
    );
    expect(r.failed.map((f) => f.tag)).toEqual(["REWARD"]);
    const v = await ledgerRejects(
      "dust deposit, submitted unevaluated",
      await build(await stuffParts(), false, ctx.attacker.w),
      ctx.attacker.w,
    );
    expect(v.phase2).toBe(true);
    // Exactly one failing script at the node: the deposit guard.
    expect(v.failingScripts).toEqual([`RewardingScript (ScriptCredential ${ctx.wallet.depositGuardHash!})`]);

    const ok = await pay(ctx.merchant.address, 8n * ADA);
    await waitForTx(ctx.provider, await submit(ok, "PASS 8 ADA after the ADA deposit and the refused dust deposit"), ctx.merchant.address);
  }, 240_000);
});
