// `just demo` — run the Mandate agent demo.
//
//   just demo                      local Yaci devnet (fresh deploy, fresh keys)
//   just demo --cap 15             the guardian proposes 15 ADA instead of 10
//   just demo --preprod            Cardano preprod, on the recorded deployment
//   just deploy-preprod            deploy to preprod once (owner-run, keys in ~/.config/cardano/)
//   just measure [--preprod]       rewrite MEASUREMENTS.md from the latest run log
//
// Writes the run's log and its rejection table: devnet runs to off-chain/.demo/
// (gitignored; devnet hashes exist only on that run's chain), preprod runs to
// docs/preprod-demo-log.json and docs/REJECTIONS.md. Exits non-zero on any
// deviation from the expected sequence.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyPolicy,
  decodeMandateSettings,
  depositToWallet,
  hasBundledBlueprint,
  lovelaceOf,
  proposePolicy,
  requireSettings,
  requireWalletUtxo,
} from "../mandate/index.js";
import { roleAddress } from "../preprod.js";
import { ada } from "../agent/critic.js";
import {
  type Deployed,
  deploy,
  deploymentsMarkdown,
  loadDeployment,
  lovelaceAt,
  saveDeployment,
  underfundedRoles,
  WALLET_DEPOSIT,
} from "./deploy.js";
import { type DemoNet, devnet, preprod } from "./net.js";
import { type DemoLog, runScenario } from "./scenario.js";

const here = dirname(fileURLToPath(import.meta.url));
const offChain = join(here, "../..");
const repo = join(offChain, "..");
const PREPROD_RECORD = join(offChain, "deployments/preprod.json");

// Strict flags: an unknown or valueless flag is an error, never a silent default.
const FLAGS = new Set(["preprod", "deploy-only", "measure"]);
const VALUED = new Set(["cap", "network"]);
const opts = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const m = argv[i]!.match(/^--([a-z-]+)(?:=(.*))?$/);
  const name = m?.[1];
  if (!m || !name || (!FLAGS.has(name) && !VALUED.has(name))) {
    console.error(`unknown argument ${argv[i]}: use --cap <ADA>, --preprod, --network devnet|preprod, --deploy-only, --measure`);
    process.exit(2);
  }
  if (VALUED.has(name)) {
    const v = m[2] ?? argv[++i];
    if (v === undefined || v.startsWith("--")) {
      console.error(`--${name} needs a value`);
      process.exit(2);
    }
    opts.set(name, v);
  } else opts.set(name, "");
}
const flag = (name: string) => opts.has(name);
const value = (name: string) => opts.get(name);
if (value("network") !== undefined && !["devnet", "preprod"].includes(value("network")!)) {
  console.error(`--network is devnet or preprod (got ${value("network")})`);
  process.exit(2);
}

const network = flag("preprod") || value("network") === "preprod" ? "preprod" : "devnet";
const deployOnly = flag("deploy-only");
const capAda = value("cap") ?? "10";
if (!/^\d+(\.\d{1,6})?$/.test(capAda) || Number(capAda) <= 0) {
  console.error(`--cap takes a positive ADA amount, e.g. --cap 10 (got ${capAda})`);
  process.exit(2);
}
if (Number(capAda) === 25) {
  console.error("--cap must differ from the starting 25 ADA cap: the Settings validator refuses a proposal equal to the policy in force");
  process.exit(2);
}
const [whole, frac = ""] = capAda.split(".");
const guardianCap = BigInt(whole!) * 1_000_000n + BigInt(frac.padEnd(6, "0"));

if (!hasBundledBlueprint()) {
  console.error("No compiled blueprint: run `just build` first.");
  process.exit(2);
}

const out = (line: string) => console.log(line);

async function preprodDeployment(net: DemoNet): Promise<Deployed> {
  const existing = loadDeployment(PREPROD_RECORD);
  if (existing) {
    const r = existing.record.roles;
    const mine = { owner: net.owner.address, guardian: net.guardian.address, agent: net.agent.address, merchant: net.merchant };
    for (const [role, address] of Object.entries(mine)) {
      if (r[role as keyof typeof r] !== address) {
        console.error(`~/.config/cardano/preprod-${role}.env is not the ${role} of the recorded deployment: this run cannot drive it.`);
        process.exit(3);
      }
    }
    out(`using the preprod deployment recorded ${existing.record.deployedAt} (off-chain/deployments/preprod.json)`);
    return existing;
  }
  const deployer = roleAddress("deployer");
  const deployerFunded = deployer !== null && (await lovelaceAt(net, deployer)) >= 250n * 1_000_000n;
  if (!deployerFunded && (await underfundedRoles(net)).length > 0) {
    console.error(
      `The preprod deployer key holds less than 250 tADA and the roles are not funded. Fund ${deployer ?? "(no deployer key in ~/.config/cardano/)"} from the\n` +
        "Cardano testnet faucet (https://docs.cardano.org/cardano-testnets/tools/faucet/, network: preprod), then re-run.",
    );
    process.exit(3);
  }
  const d = await deploy(net, (l) => out(`  deploy · ${l}`));
  saveDeployment(PREPROD_RECORD, d.record);
  writeFileSync(join(repo, "docs/DEPLOYMENTS.md"), deploymentsMarkdown(d.record));
  out("wrote off-chain/deployments/preprod.json and docs/DEPLOYMENTS.md");
  return d;
}

/**
 * Before a preprod run: the scenario starts from the initial 25 ADA mandate.
 * If an earlier run left it tightened, the owner proposes the initial policy
 * back (the owner may loosen through tighten_guard) and applies it after the
 * delay; the wallet is topped up if a run would drain its float.
 */
async function preparePreprodRun(net: DemoNet, d: Deployed): Promise<void> {
  const send = async (built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }, what: string) => {
    await built.sign();
    await built.submit();
    await net.confirm(built.txHash, d.s2.address);
    out(`  reset · ${what}: ${built.txHash}`);
  };
  const view = decodeMandateSettings((await requireSettings(net.provider, d.s2)).output.plutusData!);
  const initialCap = d.initialPolicy.maxLovelacePerPayment;
  if (view.current.maxLovelacePerPayment !== initialCap) {
    out(`the preprod mandate is at ${ada(view.current.maxLovelacePerPayment)} from an earlier run; the owner restores ${ada(initialCap)}`);
    const proposed = await proposePolicy({
      provider: net.provider,
      network: net.network,
      payer: net.owner.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      policy: d.initialPolicy,
      validFrom: await net.now(),
      authorizer: d.guard.authorizer,
      signers: [net.owner.key],
    });
    await send(proposed.built, "owner proposes the initial policy");
    while ((await net.now()) < proposed.applyAfter) await new Promise((r) => setTimeout(r, 10_000));
    const applied = await applyPolicy({
      provider: net.provider,
      network: net.network,
      payer: net.owner.w,
      settings: d.s2,
      settingsUtxo: await requireSettings(net.provider, d.s2),
      validFrom: await net.now(),
    });
    await send(applied, "owner applies it");
  } else if (view.next !== null) {
    console.error("The preprod mandate has a pending proposal over the initial policy: the owner applies or overwrites it first.");
    process.exit(3);
  }
  if (lovelaceOf(await requireWalletUtxo(net.provider, d.wallet)) < 40n * 1_000_000n) {
    const dep = await depositToWallet({ provider: net.provider, network: net.network, payer: net.owner.w, wallet: d.wallet, lovelace: WALLET_DEPOSIT });
    await dep.sign();
    await dep.submit();
    await net.confirm(dep.txHash, d.wallet.address);
    out(`  reset · owner tops the wallet up by ${ada(WALLET_DEPOSIT)}: ${dep.txHash}`);
  }
  if ((await lovelaceAt(net, net.agent.address)) < 10n * 1_000_000n) {
    console.error(`The agent key ${net.agent.address} holds less than 10 tADA (it pays fees and collateral).`);
    process.exit(3);
  }
}

/** docs/REJECTIONS.md: every refusal of the run, with the node's own words. */
function rejectionsMarkdown(log: DemoLog): string {
  const rows = log.beats
    .filter((b) => b.node && b.node.length > 0)
    .map((b) => {
      const labels: Record<string, string> = b.critic
        ? { withdraw: "the rule", spend: "Smart Wallet core" }
        : { withdraw: "tighten_guard", spend: "Mandate Settings validator" };
      const node = b
        .node!.map(
          (f) =>
            `${f.purpose} #${f.index} (${labels[f.purpose] ?? "?"}): ${f.traces.map((t) => `\`${t}\``).join(" ") || "fails (no trace strings in this validator)"}`,
        )
        .join("<br>");
      const ledger = b.ledger ? `${b.ledger.phase2 ? "phase-2 failure; " : ""}${b.ledger.failingScripts.map((s) => `\`${s.replace(/\s+/g, " ")}\``).join(", ")}` : "";
      const critic = b.critic ? `${b.critic.verdict.toUpperCase()}: ${b.critic.reasons.join("; ")}` : "n/a (governance)";
      return `| ${b.n} | ${b.title} | ${b.actor} | ${critic} | ${node} | ${ledger} |`;
    });
  const settled = log.beats.filter((b) => b.tx);
  const link = (h: string, url?: string | null) => (url ? `[\`${h.slice(0, 16)}…\`](${url})` : `\`${h}\``);
  return [
    "# Rejections",
    "",
    `Generated by \`just demo${log.network === "preprod" ? " --preprod" : ""}\` on **${log.network}**, ${log.startedAt}` +
      (log.network === "devnet" ? " (a local Yaci devnet: its transaction hashes exist only on that run's chain)." : "."),
    `Guardian's proposed cap: ${log.guardianCapAda}. Rule script hash: \`${log.deployment.ruleHash}\`.`,
    "",
    "Each row is a transaction signed by the step's actor. \"Critic\" is the off-chain pre-check (`off-chain/src/agent/critic.ts`);",
    "\"Node evaluation\" is Ogmios `evaluateTransaction` on the signed transaction; \"Ledger\" is the node's answer when the",
    "same signed transaction is submitted anyway. A refused transaction never reaches a block and spends nothing.",
    "",
    "| Step | Transaction | Signed by | Critic | Node evaluation (failing script: trace) | Ledger |",
    "|---|---|---|---|---|---|",
    ...rows,
    "",
    "## Settled in the same run",
    "",
    "| Step | What | Transaction |",
    "|---|---|---|",
    ...settled.map((b) => `| ${b.n} | ${b.title}${b.plan ? ` (${b.plan.intent})` : ""} | ${link(b.tx!, b.explorer)} |`),
    "",
    `Critic and node agreed on ${log.agreement.agreed} of ${log.agreement.checked} candidate payments. Run time ${log.wallClockSeconds} s.`,
    "",
  ].join("\n");
}

/** docs/MEASUREMENTS.md: script sizes, and the fee, size and execution units of every submitted transaction. */
function measurementsMarkdown(log: DemoLog): string {
  const costed = log.beats.filter((b) => b.cost);
  const fmt = (n: number) => n.toLocaleString("en-US");
  const MAX_TX_MEM = 14_000_000;
  const MAX_TX_STEPS = 10_000_000_000;
  return [
    "# Measurements",
    "",
    `From \`just demo${log.network === "preprod" ? " --preprod" : ""}\` on **${log.network}**, ${log.startedAt}` +
      (log.network === "devnet" ? " (local Yaci devnet; transaction hashes exist only on that run's chain)." : "."),
    "Every number is read from the signed transaction bytes the run submitted (`off-chain/src/demo/scenario.ts` `txCost`).",
    "",
    "## Script sizes (parameters applied; flat-encoded program bytes)",
    "",
    "| Script | Bytes |",
    "|---|---|",
    ...Object.entries(log.deployment.scriptBytes).map(([k, v]) => `| \`${k}\` | ${fmt(v)} |`),
    "",
    "## Submitted transactions",
    "",
    `Execution units per redeemer; the share is of the per-transaction limits (${fmt(MAX_TX_MEM)} memory, ${fmt(MAX_TX_STEPS)} steps).`,
    "",
    "| Step | Transaction | Fee | Size | Redeemers: memory / steps |",
    "|---|---|---|---|---|",
    ...costed.map((b) => {
      const c = b.cost!;
      const mem = c.redeemers.reduce((s, r) => s + r.mem, 0);
      const steps = c.redeemers.reduce((s, r) => s + r.steps, 0);
      const per = c.redeemers.map((r) => `${r.tag} #${r.index}: ${fmt(r.mem)} / ${fmt(r.steps)}`).join("<br>");
      const total = c.redeemers.length
        ? `<br>total ${(100 * mem / MAX_TX_MEM).toFixed(1)}% mem, ${(100 * steps / MAX_TX_STEPS).toFixed(1)}% steps`
        : "";
      const title = b.plan ? `${b.title}: ${b.plan.intent}` : b.title;
      return `| ${b.n} | ${title} | ${ada(BigInt(c.feeLovelace))} | ${fmt(c.sizeBytes)} B | ${per || "(no scripts)"}${total} |`;
    }),
    "",
  ].join("\n");
}

async function main() {
  if (flag("measure")) {
    const preprodLog = join(repo, "docs/preprod-demo-log.json");
    const devnetLog = join(offChain, ".demo/devnet-demo-log.json");
    const usePreprod = network === "preprod" || (!existsSync(devnetLog) && existsSync(preprodLog));
    const src = usePreprod ? preprodLog : devnetLog;
    if (!existsSync(src)) {
      console.error(`No demo log at ${src}: run \`just demo${usePreprod ? " --preprod" : ""}\` first.`);
      process.exit(2);
    }
    const target = usePreprod ? join(repo, "docs/MEASUREMENTS.md") : join(offChain, ".demo/MEASUREMENTS.md");
    writeFileSync(target, measurementsMarkdown(JSON.parse(readFileSync(src, "utf8")) as DemoLog));
    out(`wrote ${target.replace(`${repo}/`, "")} from ${src.replace(`${repo}/`, "")}`);
    return;
  }
  let net: DemoNet;
  let d: Deployed;
  if (network === "preprod") {
    net = await preprod();
    d = await preprodDeployment(net);
    if (deployOnly) return;
    await preparePreprodRun(net, d);
  } else {
    const indexer = (process.env.INDEXER_URL ?? "").trim();
    if (!indexer) {
      console.error("No devnet: run `just demo` (it starts one), or set INDEXER_URL to a running Yaci devnet.");
      process.exit(2);
    }
    out(`devnet ${indexer}: funding fresh demo keys and deploying …`);
    net = await devnet(indexer, (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim());
    d = await deploy(net, (l) => out(`  deploy · ${l}`));
  }
  const log = await runScenario(net, d, { guardianCap, out });
  const logPath = network === "preprod" ? join(repo, "docs/preprod-demo-log.json") : join(offChain, ".demo/devnet-demo-log.json");
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, `${JSON.stringify(log, null, 2)}\n`);
  // Only a preprod run (hashes that resolve on a public explorer) writes the committed docs.
  const rejections = network === "preprod" ? join(repo, "docs/REJECTIONS.md") : join(offChain, ".demo/REJECTIONS.md");
  writeFileSync(rejections, rejectionsMarkdown(log));
  writeFileSync(rejections.replace("REJECTIONS.md", "MEASUREMENTS.md"), measurementsMarkdown(log));
  out(`log: ${logPath.replace(`${repo}/`, "")} · ${rejections.replace(`${repo}/`, "")} · guardian cap ${ada(guardianCap)}`);
  if (!log.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});

