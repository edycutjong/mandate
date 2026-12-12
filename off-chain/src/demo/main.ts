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
  requireDeployedWallet,
} from "../mandate/index.js";
import { koiosTip, roleAddress } from "../preprod.js";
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
import { type DemoNet, devnet, preprod, preprodEval } from "./net.js";
import type { EvaluationLedger } from "./shadow.js";
import { type DemoLog, runScenario } from "./scenario.js";

const here = dirname(fileURLToPath(import.meta.url));
const offChain = join(here, "../..");
const repo = join(offChain, "..");
const PREPROD_RECORD = join(offChain, "deployments/preprod.json");

// Strict flags: an unknown or valueless flag is an error, never a silent default.
const FLAGS = new Set(["preprod", "preprod-eval", "deploy-only", "measure"]);
const VALUED = new Set(["cap", "network"]);
const opts = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const m = argv[i]!.match(/^--([a-z-]+)(?:=(.*))?$/);
  const name = m?.[1];
  if (!m || !name || (!FLAGS.has(name) && !VALUED.has(name))) {
    console.error(`unknown argument ${argv[i]}: use --cap <ADA>, --preprod, --preprod-eval, --network devnet|preprod|preprod-eval, --deploy-only, --measure`);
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
if (value("network") !== undefined && !["devnet", "preprod", "preprod-eval"].includes(value("network")!)) {
  console.error(`--network is devnet, preprod or preprod-eval (got ${value("network")})`);
  process.exit(2);
}

const network: DemoNet["kind"] =
  flag("preprod-eval") || value("network") === "preprod-eval"
    ? "preprod-eval"
    : flag("preprod") || value("network") === "preprod"
      ? "preprod"
      : "devnet";
if (flag("preprod") && flag("preprod-eval")) {
  console.error("--preprod and --preprod-eval are exclusive");
  process.exit(2);
}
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
    // Hashes match (rebuild); now the wallet's datum on chain must be the permission set the record describes.
    await requireDeployedWallet(net.provider, existing.wallet);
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
  const lim = log.limits;
  return [
    "# Measurements",
    "",
    `From \`just demo${log.network === "devnet" ? "" : ` --${log.network}`}\` on **${log.network}**, ${log.startedAt}` +
      (log.network === "devnet"
        ? " (local Yaci devnet; transaction hashes exist only on that run's chain)."
        : log.network === "preprod-eval"
          ? " (evaluation only: nothing was submitted, no hash resolves on chain)."
          : "."),
    `Every number is read from the signed transaction bytes the run ${log.network === "preprod-eval" ? "evaluated" : "submitted"} (\`off-chain/src/demo/scenario.ts\` \`txCost\`).`,
    "",
    "## Script sizes (parameters applied; flat-encoded program bytes)",
    "",
    "| Script | Bytes |",
    "|---|---|",
    ...Object.entries(log.deployment.scriptBytes).map(([k, v]) => `| \`${k}\` | ${fmt(v)} |`),
    "",
    `## ${log.network === "preprod-eval" ? "Evaluated" : "Submitted"} transactions`,
    "",
    lim
      ? `Execution units per redeemer; the share is of the per-transaction limits read from ${log.network === "devnet" ? "devnet" : "preprod"}'s protocol parameters (epoch ${lim.epoch}): ${fmt(lim.maxTxExMem)} memory, ${fmt(lim.maxTxExSteps)} steps.`
      : "Execution units per redeemer (this log predates recording the network's per-transaction limits, so no share is shown).",
    "",
    "| Step | Transaction | Fee | Size | Redeemers: memory / steps |",
    "|---|---|---|---|---|",
    ...costed.map((b) => {
      const c = b.cost!;
      const mem = c.redeemers.reduce((s, r) => s + r.mem, 0);
      const steps = c.redeemers.reduce((s, r) => s + r.steps, 0);
      const per = c.redeemers.map((r) => `${r.tag} #${r.index}: ${fmt(r.mem)} / ${fmt(r.steps)}`).join("<br>");
      const total = c.redeemers.length && lim
        ? `<br>total ${(100 * mem / lim.maxTxExMem).toFixed(1)}% mem, ${(100 * steps / lim.maxTxExSteps).toFixed(1)}% steps`
        : "";
      const title = b.plan ? `${b.title}: ${b.plan.intent}` : b.title;
      return `| ${b.n} | ${title} | ${ada(BigInt(c.feeLovelace))} | ${fmt(c.sizeBytes)} B | ${per || "(no scripts)"}${total} |`;
    }),
    "",
  ].join("\n");
}

/**
 * docs/PREPROD-EVALUATION.md, from `just demo --preprod-eval`: what preprod's
 * own evaluator said about every transaction of the deploy and the demo. No
 * transaction hash appears: none of these transactions exists on chain.
 */
async function preprodEvaluationMarkdown(
  log: DemoLog,
  d: Deployed,
  ledger: EvaluationLedger,
  start: Awaited<ReturnType<typeof koiosTip>>,
): Promise<string> {
  const end = await koiosTip();
  const p = await ledger.protocol();
  const fmt = (n: number | bigint) => Number(n).toLocaleString("en-US");
  const applied = new Map(ledger.applied.map((a) => [a.hash, a]));
  const budgets = (hash: string | undefined) => {
    const a = hash ? applied.get(hash) : undefined;
    if (!a) return "";
    return a.budgets.length ? a.budgets.map((b) => `${b.purpose}[${b.index}] ${fmt(b.memory)} / ${fmt(b.cpu)}`).join("<br>") : "(no scripts)";
  };
  const sizeFee = (hash: string | undefined) => {
    const a = hash ? applied.get(hash) : undefined;
    return a ? `${fmt(a.size)} B, ${ada(a.fee)}` : "";
  };
  const deployRows = d.record.steps.map((s, i) => `| ${i + 1} | ${s.step} | ${budgets(s.tx) || "?"} | ${sizeFee(s.tx)} |`);
  const beatRows = log.beats.map((b) => {
    const title = b.plan ? `${b.title}: ${b.plan.intent}` : b.title;
    const critic = b.critic ? `${b.critic.verdict.toUpperCase()}${b.critic.first ? ` (${b.critic.first})` : ""}` : "n/a (governance)";
    const evaluator =
      b.node && b.node.length
        ? `**fails**: ${b.node.map((f) => `${f.purpose}[${f.index}] ${f.traces.map((t) => `\`${t}\``).join(" ") || "(no trace strings in this validator)"}`).join("<br>")}`
        : b.tx
          ? `passes: ${budgets(b.tx)}`
          : b.node
            ? "passes (a control: evaluated, never submitted)"
            : "not evaluated";
    const outcome = b.tx
      ? `applied (${sizeFee(b.tx)})`
      : b.ledger
        ? `refused: ${b.ledger.failingScripts.map((x) => `\`${x.replace(/ \(input [0-9a-f]+#\d+\)$/, "")}\``).join(", ") || "?"}`
        : "not submitted";
    return `| ${b.n} | ${title} | ${b.actor} | ${critic} | ${evaluator} | ${outcome} |`;
  });
  return [
    "# Preprod evaluation (no tADA, nothing submitted)",
    "",
    `Generated by \`just demo --preprod-eval\` ${log.startedAt}: preprod tip epoch ${start.epoch} slot ${fmt(start.slot)} at the start,`,
    `epoch ${end.epoch} slot ${fmt(end.slot)} at the end; ${log.wallClockSeconds} s. Guardian's proposed cap: ${log.guardianCapAda}.`,
    "",
    "The same deploy and demo code as `just demo`, but every transaction goes to **Cardano preprod's own script evaluator**",
    "(Ogmios `evaluateTransaction` through Koios, keyless) instead of a local devnet, with every output it reads passed as",
    "`additionalUtxo`. Preprod's live protocol parameters, Plutus V3 cost model and clock apply. Before the scripts run, the",
    "transaction passes the phase-1 ledger checks modelled in `off-chain/src/demo/shadow.ts`: inputs unspent; size and declared",
    "execution units under the per-tx max; fee >= the minimum for its size and units; collateral (key inputs, input cap,",
    "collateral %, total); validity range vs preprod's current slot; withdrawals only from reward accounts registered before",
    "the transaction; valid Ed25519 witnesses for key inputs, collateral, required signers, key withdrawals and key",
    "certificates; a redeemer for every script input, Plutus mint, script withdrawal and witnessed script certificate; value",
    "conservation incl. native assets, mint and deposits. After the scripts pass, each redeemer's declared budget must cover",
    "what preprod measured. Only then is it applied to an in-memory UTxO set; a refused transaction changes nothing. The",
    "role keys are fresh per run and start with made-up UTxOs. Each check has an offline test that makes it refuse",
    "(`off-chain/src/demo/shadow.test.ts`); the mint and deposit terms of value conservation are exercised by the",
    "deployment below, whose mints and stake registration were applied.",
    "",
    "**What this is not:** settlement. Nothing was submitted, no block holds these transactions, and no hash from this run",
    "resolves on an explorer. Consensus and the ledger rules not listed above (e.g. min-ADA per output, script data hash,",
    "native scripts) were not checked. On-chain evidence is the funded `just demo --preprod` run, which writes `docs/DEPLOYMENTS.md`",
    "and `docs/REJECTIONS.md`; neither exists until that run has happened.",
    "",
    `Protocol parameters read from preprod (epoch ${p.epoch}): fee ${p.minFeeA} lovelace/B + ${fmt(p.minFeeB)}, max tx ${fmt(p.maxTxSize)} B,`,
    `max execution units per tx ${fmt(BigInt(p.maxTxExMem))} memory / ${fmt(BigInt(p.maxTxExSteps))} steps.`,
    "",
    "## Deployment",
    "",
    "Every step below passed preprod's evaluator and the phase-1 checks and was applied to the evaluation ledger.",
    "Budgets are what preprod's evaluator measured (memory / cpu steps) for each redeemer.",
    "",
    "| # | Step | Preprod evaluator: redeemer memory / cpu | Size, fee |",
    "|---|---|---|---|",
    ...deployRows,
    "",
    "## Demo",
    "",
    "\"Critic\" is the agent's pre-check on the exact transaction bytes (`off-chain/src/agent/critic.ts`), with its first",
    "violation. \"Preprod evaluator\" is preprod's verdict on the signed transaction: every failing script with its traces,",
    "or the measured budgets when all pass. A refused transaction is never applied.",
    "",
    "| Step | Transaction | Signed by | Critic | Preprod evaluator | Evaluation ledger |",
    "|---|---|---|---|---|---|",
    ...beatRows,
    "",
    `Critic and preprod's evaluator agreed on ${log.agreement.agreed} of ${log.agreement.checked} candidate payments.` +
      (log.deviations.length ? ` Deviations: ${log.deviations.join("; ")}.` : " No deviation from the expected sequence."),
    "",
    "## Script sizes (parameters applied; flat-encoded program bytes)",
    "",
    "| Script | Bytes |",
    "|---|---|",
    ...Object.entries(log.deployment.scriptBytes).map(([k, v]) => `| \`${k}\` | ${fmt(v)} |`),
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
  let evalStart: Awaited<ReturnType<typeof koiosTip>> | undefined;
  if (network === "preprod") {
    net = await preprod();
    d = await preprodDeployment(net);
    if (deployOnly) return;
    await preparePreprodRun(net, d);
  } else if (network === "preprod-eval") {
    const tip = await koiosTip();
    out(`preprod-eval: preprod's evaluator (Koios keyless, tip epoch ${tip.epoch} slot ${tip.slot}) over an in-memory ledger; nothing is submitted`);
    net = await preprodEval();
    evalStart = tip;
    d = await deploy(net, (l) => out(`  deploy · ${l}`));
    if (deployOnly) return;
  } else {
    const indexer = (process.env.INDEXER_URL ?? "").trim();
    if (!indexer) {
      console.error("No devnet: run `just demo` (it starts one), or set INDEXER_URL to a running Yaci devnet.");
      process.exit(2);
    }
    out(`devnet ${indexer}: funding fresh demo keys and deploying …`);
    net = await devnet(indexer, (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim());
    d = await deploy(net, (l) => out(`  deploy · ${l}`));
    // Local only (gitignored): lets `just frontend` read this devnet's live state while it runs.
    saveDeployment(join(offChain, ".demo/devnet-deployment.json"), d.record);
  }
  const log = await runScenario(net, d, { guardianCap, out });
  const logPath = network === "preprod" ? join(repo, "docs/preprod-demo-log.json") : join(offChain, `.demo/${network}-demo-log.json`);
  mkdirSync(dirname(logPath), { recursive: true });
  writeFileSync(logPath, `${JSON.stringify(log, null, 2)}\n`);
  // Only a preprod run (hashes that resolve on a public explorer) writes the committed docs.
  const rejections =
    network === "preprod"
      ? join(repo, "docs/REJECTIONS.md")
      : join(offChain, network === "devnet" ? ".demo/REJECTIONS.md" : `.demo/${network}-REJECTIONS.md`);
  writeFileSync(rejections, rejectionsMarkdown(log));
  writeFileSync(rejections.replace("REJECTIONS.md", "MEASUREMENTS.md"), measurementsMarkdown(log));
  if (network === "preprod-eval") {
    // Committed: no transaction hash in it (none exists on chain), only what preprod's evaluator said.
    const doc = join(repo, "docs/PREPROD-EVALUATION.md");
    writeFileSync(doc, await preprodEvaluationMarkdown(log, d, net.provider as unknown as EvaluationLedger, evalStart!));
    // The same run for the dashboard, minus the evaluation ledger's transaction ids (they exist on no chain).
    const committed: DemoLog = { ...log, beats: log.beats.map(({ tx: _tx, explorer: _explorer, ...beat }) =>
        ({
        ...beat,
        ...(beat.note ? { note: beat.note.replace(/\([0-9a-f]{16}…\)/g, "(in the evaluation ledger)") } : {}),
        ...(beat.ledger
          ? { ledger: { ...beat.ledger, failingScripts: beat.ledger.failingScripts.map((s) => s.replace(/\b[0-9a-f]{64}\b/g, "(evaluation-ledger tx)")) } }
          : {}),
      }),
      ),
    };
    writeFileSync(join(repo, "docs/preprod-eval-demo-log.json"), `${JSON.stringify(committed, null, 2)}\n`);
    out(`wrote docs/PREPROD-EVALUATION.md and docs/preprod-eval-demo-log.json`);
  }
  out(`log: ${logPath.replace(`${repo}/`, "")} · ${rejections.replace(`${repo}/`, "")} · guardian cap ${ada(guardianCap)}`);
  if (!log.ok) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});

