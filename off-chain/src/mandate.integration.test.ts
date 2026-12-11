// Mandate on a Yaci devnet: Settings #1 (wallet config, reference `settings`
// validator) + Mandate Settings #2 (`settings_typed`, our MandateSettings) +
// a Smart Wallet whose only spender is our `settings_bound_limit` rule.
// Runs under `just test` (devnet/scripts/devnet-test.sh sets INDEXER_URL);
// skips when no devnet is configured.

import { existsSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";
import { hasBundledBlueprint } from "./contract.js";
import {
  applyPolicy,
  agentPaymentParts,
  PAYMENT_TTL_MS,
  buildAgentPayment,
  decodeMandateSettings,
  depositToWallet,
  explainRejection,
  findSettings,
  findWalletUtxo,
  launchSettingsInstance,
  mandateSettingsToData,
  type MandatePolicy,
  mintMandateWallet,
  paymentKeyHash,
  proposePolicy,
  type Rejection,
  walletConfigValue,
} from "./mandate.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { chainTime } from "./settings.js";

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const ADA = 1_000_000n;

async function submit(built: BuiltTx): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (err) {
    // Print the node's verdict before failing: a refusal is otherwise opaque.
    console.error("submit refused:", JSON.stringify(explainRejection(err)));
    throw err;
  }
  return built.txHash;
}

/** The verbatim error and script traces a rejected build produced. */
async function rejection(attempt: () => Promise<unknown>): Promise<Rejection> {
  try {
    await attempt();
  } catch (err) {
    return explainRejection(err);
  }
  throw new Error("expected the transaction to be rejected, but it was accepted");
}

(canRun ? describe : describe.skip)("Mandate on a Yaci devnet", () => {
  it("gates every agent spend by the governed Mandate Settings policy", async () => {
    const t0 = Date.now();
    const log = (step: string, detail = "") =>
      console.log(`[mandate e2e +${((Date.now() - t0) / 1000).toFixed(1)}s] ${step} ${detail}`);
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const newWallet = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const w = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await w.init();
      return { w, words, address: await w.getChangeAddress() };
    };
    const owner = await newWallet();
    const guardian = await newWallet();
    const agent = await newWallet();
    const merchant = await newWallet();
    for (const [who, ada] of [
      [owner, "1000"],
      [owner, "1000"],
      [owner, "10"],
      [guardian, "100"],
      [guardian, "10"],
      [agent, "100"],
      [agent, "10"],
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

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: owner.words,
      },
      provider,
    );
    const ownerKey = paymentKeyHash(owner.address);
    const guardianKey = paymentKeyHash(guardian.address);
    const agentKey = paymentKeyHash(agent.address);

    // Settings #1: the wallet's M-of-N floor (members = [agent], threshold 1),
    // on the REFERENCE `settings` validator (WalletConfig has two fields).
    const s1 = await launchSettingsInstance({
      provider,
      network,
      networkId: 0,
      payer: owner.w,
      typed: false,
      proposeKeyHash: ownerKey,
      applyKeyHash: ownerKey,
      applyDelay: 0,
      value: walletConfigValue(agentKey),
    });
    await waitForTx(provider, await submit(s1.built), s1.settings.address);
    log("Settings #1 (wallet config) launched", s1.built.txHash);

    // Settings #2: the Mandate policy on `settings_typed`; guardian proposes,
    // owner applies.
    const policy: MandatePolicy = {
      maxLovelacePerPayment: 25n * ADA,
      allowedRecipients: [merchant.address],
      expiresAt: BigInt(Date.now() + 14 * 24 * 3600 * 1000),
    };
    const s2 = await launchSettingsInstance({
      provider,
      network,
      networkId: 0,
      payer: owner.w,
      typed: true,
      proposeKeyHash: guardianKey,
      applyKeyHash: ownerKey,
      applyDelay: 0,
      value: mandateSettingsToData(policy),
    });
    await waitForTx(provider, await submit(s2.built), s2.settings.address);
    log("Settings #2 (Mandate policy, settings_typed) launched", s2.built.txHash);
    const s2Utxo = (await findSettings(provider, s2.settings))!;
    const s1Utxo = (await findSettings(provider, s1.settings))!;
    const read = decodeMandateSettings(s2Utxo.output.plutusData!);
    expect(read.current.maxLovelacePerPayment).toBe(25n * ADA);
    expect(read.current.recipientKeyHashes).toEqual([paymentKeyHash(merchant.address)]);
    log("Settings #2 datum round-trips", JSON.stringify(read.current, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

    const minted = await mintMandateWallet({
      provider,
      network,
      networkId: 0,
      owner: owner.w,
      ownerKeyHash: ownerKey,
      walletConfig: s1.settings,
      mandateSettings: s2.settings,
    });
    await waitForTx(provider, await submit(minted.built), minted.wallet.address);
    const wallet = minted.wallet;
    log("Smart Wallet minted; spenders = { settings_bound_limit }", `rule ${wallet.ruleHash}`);

    const deposit = await depositToWallet({
      provider,
      network,
      payer: owner.w,
      wallet,
      lovelace: 200n * ADA,
    });
    await waitForTx(provider, await submit(deposit), wallet.address);
    log("deposited 200 ADA", deposit.txHash);

    const payment = async (lovelace: bigint, withMandateRef = true, evaluate = true) => {
      const walletUtxo = (await findWalletUtxo(provider, wallet))!;
      // A finite validity window (I7), from the latest block.
      const from = await chainTime(provider);
      return buildAgentPayment({
        provider,
        network,
        agent: agent.w,
        parts: agentPaymentParts({
          wallet,
          walletUtxo,
          walletConfigUtxo: s1Utxo,
          mandateSettingsUtxo: withMandateRef ? (await findSettings(provider, s2.settings))! : null,
          agentKeyHash: agentKey,
          payTo: merchant.address,
          lovelace,
          validFrom: from,
          validUntil: from + PAYMENT_TTL_MS,
        }),
        evaluate,
      });
    };

    // Legitimate: 12 ADA to the allow-listed merchant, under the 25 ADA cap.
    const ok = await payment(12n * ADA);
    await waitForTx(provider, await submit(ok), merchant.address);
    log("PASS legitimate 12 ADA payment settled", ok.txHash);

    // No Mandate Settings reference input: the rule cannot read a policy.
    const noRef = await rejection(() => payment(5n * ADA, false));
    log("REJECTED spend without the Mandate Settings reference input:", JSON.stringify(noRef));
    expect(noRef.scriptLogs).toContain("mandate: no Mandate Settings reference input");

    // Over the cap: 40 ADA > 25 ADA.
    const overCap = await rejection(() => payment(40n * ADA));
    log("REJECTED 40 ADA payment over the 25 ADA cap:", JSON.stringify(overCap));
    expect(overCap.scriptLogs).toContain("mandate: payment exceeds the per-payment cap");

    // The same over-cap payment, built WITHOUT local evaluation and submitted
    // to the devnet node: the ledger runs the scripts and refuses it.
    const raw = await payment(40n * ADA, true, false);
    const signed = await agent.w.signTx(raw.tx);
    const ledger = await rejection(() => provider.submitTx(signed));
    // The node reports a phase-2 failure of our rule (it does not echo traces).
    const nodeText = JSON.stringify(ledger).replace(/\\+"/g, '"');
    const verdict = [
      nodeText.match(/ValidationTagMismatch \(IsValid True\)/)?.[0],
      nodeText.match(/RewardingScript \(ScriptCredential [0-9a-f]{56}\)/)?.[0],
      nodeText.match(/CekError[^\\]*/)?.[0],
    ];
    log("LEDGER REJECTED the raw 40 ADA payment (node verdict):", JSON.stringify(verdict));
    expect(verdict[0]).toBeDefined();
    expect(verdict[1]).toBe(`RewardingScript (ScriptCredential ${wallet.ruleHash})`);

    // Guardian tightens the cap to 10 ADA (propose), owner applies.
    const now = await chainTime(provider);
    const tightened: MandatePolicy = { ...policy, maxLovelacePerPayment: 10n * ADA };
    const proposal = await proposePolicy({
      provider,
      network,
      guardian: guardian.w,
      settings: s2.settings,
      settingsUtxo: (await findSettings(provider, s2.settings))!,
      current: { current: mandateSettingsToData(policy), next: null, nextApply: null },
      policy: tightened,
      validFrom: now,
    });
    await waitForTx(provider, await submit(proposal.built), s2.settings.address);
    log("guardian proposed cap 10 ADA", proposal.built.txHash);
    await waitUntil(provider, proposal.applyAfter);
    const applied = await applyPolicy({
      provider,
      network,
      owner: owner.w,
      settings: s2.settings,
      settingsUtxo: (await findSettings(provider, s2.settings))!,
      current: {
        current: mandateSettingsToData(policy),
        next: mandateSettingsToData(tightened),
        nextApply: proposal.applyAfter,
      },
      validFrom: await chainTime(provider),
    });
    await waitForTx(provider, await submit(applied), s2.settings.address);
    const after = decodeMandateSettings((await findSettings(provider, s2.settings))!.output.plutusData!);
    expect(after.current.maxLovelacePerPayment).toBe(10n * ADA);
    expect(after.next).toBeNull();
    log("owner applied; Settings #2 current cap =", `${after.current.maxLovelacePerPayment} lovelace (${applied.txHash})`);

    // The same 12 ADA payment that settled before is now over the cap.
    const afterTighten = await rejection(() => payment(12n * ADA));
    log("REJECTED 12 ADA payment after the tighten:", JSON.stringify(afterTighten));
    expect(afterTighten.scriptLogs).toContain("mandate: payment exceeds the per-payment cap");
  }, 900_000);
});
