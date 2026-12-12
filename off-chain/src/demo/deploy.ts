// Deploy one Mandate: Settings #1 (wallet config), the tighten_guard stake
// registration, Mandate Settings #2 (propose_auth = the guard, apply_auth =
// the owner), the Smart Wallet whose only spender is settings_bound_limit
// (rule and deposit guard registered in the mint), and the wallet deposit. The same code path on
// a devnet and on preprod. The record keeps every parameter needed to rebuild
// the scripts, so later runs reuse a preprod deployment instead of redeploying.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type BuiltTx, output } from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, type SettingsParams, type WalletParams } from "@contracts-library/meshjs";
import {
  buildTx,
  depositToWallet,
  launchSettingsInstance,
  type MandatePolicy,
  mandateSettingsToData,
  type MandateWallet,
  mintMandateWallet,
  registerTightenGuard,
  requireDeployedWallet,
  type SettingsInstance,
  settingsInstance,
  type TightenGuard,
  tightenGuard,
  walletConfigValue,
  walletFromParams,
} from "../mandate/index.js";
import { roleWallet } from "../preprod.js";
import type { DemoNet } from "./net.js";

const ADA = 1_000_000n;

/** The demo mandate's starting policy: 25 ADA cap, the merchant only. */
export const INITIAL_CAP = 25n * ADA;
/** Lovelace the owner deposits into the wallet. */
export const WALLET_DEPOSIT = 100n * ADA;

export type DeployStep = { step: string; tx: string; explorer: string | null };

export type Deployment = {
  network: "devnet" | "preprod" | "preprod-eval";
  deployedAt: string;
  roles: { owner: string; guardian: string; agent: string; merchant: string; attacker: string };
  walletConfig: { params: SettingsParams; policyId: string; address: string };
  mandateSettings: { params: SettingsParams; policyId: string; address: string };
  guard: { hash: string; guardianKeyHash: string; ownerKeyHash: string };
  wallet: { params: WalletParams; hash: string; address: string; tokenName: string; ruleHash: string; depositGuard: boolean };
  initialPolicy: { maxLovelacePerPayment: string; allowedRecipients: string[]; expiresAt: string };
  steps: DeployStep[];
};

/** Live objects rebuilt from a deployment record. */
export type Deployed = {
  record: Deployment;
  s1: SettingsInstance;
  s2: SettingsInstance;
  guard: TightenGuard;
  wallet: MandateWallet;
  initialPolicy: MandatePolicy;
};

export function rebuild(record: Deployment): Deployed {
  const s1 = settingsInstance(record.walletConfig.params, false, 0);
  const s2 = settingsInstance(record.mandateSettings.params, true, 0);
  // Never default this: a guess would rebuild a wallet that is not the deployed one.
  if (typeof record.wallet.depositGuard !== "boolean") {
    throw new Error("deployment record has no wallet.depositGuard (it predates the deposit guard): redeploy");
  }
  const wallet = walletFromParams(record.wallet.params, s2.policyId, 0, undefined, record.wallet.depositGuard);
  const guard = tightenGuard({ guardianKeyHash: record.guard.guardianKeyHash, ownerKeyHash: record.guard.ownerKeyHash });
  // The rebuilt scripts must be the deployed ones, byte for byte.
  const checks: [string, string, string][] = [
    ["Settings #1", s1.policyId, record.walletConfig.policyId],
    ["Mandate Settings", s2.policyId, record.mandateSettings.policyId],
    ["wallet", wallet.hash, record.wallet.hash],
    ["rule", wallet.ruleHash, record.wallet.ruleHash],
    ["guard", guard.hash, record.guard.hash],
  ];
  for (const [what, got, want] of checks) {
    if (got !== want) throw new Error(`${what}: rebuilt hash ${got} differs from the deployed ${want}`);
  }
  return {
    record,
    s1,
    s2,
    guard,
    wallet,
    initialPolicy: {
      maxLovelacePerPayment: BigInt(record.initialPolicy.maxLovelacePerPayment),
      allowedRecipients: record.initialPolicy.allowedRecipients,
      expiresAt: BigInt(record.initialPolicy.expiresAt),
    },
  };
}

export function loadDeployment(path: string): Deployed | null {
  return existsSync(path) ? rebuild(JSON.parse(readFileSync(path, "utf8")) as Deployment) : null;
}

export function saveDeployment(path: string, record: Deployment): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
}

type Log = (line: string) => void;

/**
 * PREPROD only: fund the owner, guardian and agent keys from the deployer key
 * (the faucet funds the deployer; HUMAN step). Skips any role already funded.
 */
/** Lovelace held at an address. */
export async function lovelaceAt(net: DemoNet, address: string): Promise<bigint> {
  return (await net.provider.fetchAddressUTxOs(address))
    .flatMap((u) => u.output.amount)
    .filter((x) => x.unit === "lovelace")
    .reduce((s, x) => s + BigInt(x.quantity), 0n);
}

/** What each role needs on preprod: the owner deploys and deposits, the guardian proposes, the agent pays fees. */
export const ROLE_FUNDING = (net: DemoNet): [string, bigint[]][] => [
  [net.owner.address, [150n * ADA, 10n * ADA]],
  [net.guardian.address, [15n * ADA, 5n * ADA]],
  [net.agent.address, [30n * ADA, 10n * ADA]],
];

/** The roles below their funding target. */
export async function underfundedRoles(net: DemoNet): Promise<string[]> {
  const short: string[] = [];
  for (const [address, amounts] of ROLE_FUNDING(net)) {
    if ((await lovelaceAt(net, address)) < amounts.reduce((s, x) => s + x, 0n)) short.push(address);
  }
  return short;
}

export async function fundRoles(net: DemoNet, log: Log): Promise<DeployStep | null> {
  const outs = [];
  for (const [address, amounts] of ROLE_FUNDING(net)) {
    if ((await lovelaceAt(net, address)) >= amounts.reduce((s, x) => s + x, 0n)) continue;
    for (const amount of amounts) outs.push(output({ address, value: [{ unit: "lovelace", quantity: amount.toString() }] }));
  }
  if (outs.length === 0) {
    log("roles already funded");
    return null;
  }
  const deployer = await roleWallet("deployer", net.provider as never);
  const built = await buildTx({ provider: net.provider, network: net.network, payer: deployer, parts: outs });
  await built.sign();
  await built.submit();
  await net.confirm(built.txHash, net.agent.address);
  log(`funded owner/guardian/agent from the deployer: ${built.txHash}`);
  return { step: "fund owner, guardian, agent from the deployer", tx: built.txHash, explorer: net.explorer(built.txHash) };
}

export async function deploy(net: DemoNet, log: Log): Promise<Deployed> {
  const steps: DeployStep[] = [];
  const send = async (built: BuiltTx, step: string, address?: string) => {
    await built.sign();
    await built.submit();
    await net.confirm(built.txHash, address);
    steps.push({ step, tx: built.txHash, explorer: net.explorer(built.txHash) });
    log(`${step}: ${net.kind === "preprod-eval" ? "applied in the evaluation ledger (not on chain)" : built.txHash}`);
    return built.txHash;
  };
  if (net.kind === "preprod") {
    const funded = await fundRoles(net, log);
    if (funded) steps.push(funded);
  }
  const common = { provider: net.provider, network: net.network, networkId: net.networkId, payer: net.owner.w };

  // Settings #1: the wallet's M-of-N floor (members = [agent], threshold 1).
  const s1 = await launchSettingsInstance({
    ...common,
    typed: false,
    proposeAuth: { kind: "key", hash: net.owner.key },
    applyAuth: { kind: "key", hash: net.owner.key },
    applyDelay: 0,
    value: walletConfigValue(net.agent.key),
  });
  await send(s1.built, "launch Settings #1 (wallet config: agent, threshold 1)", s1.settings.address);

  // I10: the tighten-only guard is Mandate Settings' propose_auth.
  const guard = tightenGuard({ guardianKeyHash: net.guardian.key, ownerKeyHash: net.owner.key });
  await send(await registerTightenGuard({ ...common, guard }), "register the tighten_guard stake credential");

  // Mandate Settings #2: the governed policy the rule reads.
  const initialPolicy: MandatePolicy = {
    maxLovelacePerPayment: INITIAL_CAP,
    allowedRecipients: [net.merchant],
    expiresAt: BigInt((await net.now()) + net.mandateLifetimeMs),
  };
  const s2 = await launchSettingsInstance({
    ...common,
    typed: true,
    proposeAuth: guard.credential,
    applyAuth: { kind: "key", hash: net.owner.key },
    applyDelay: net.applyDelayMs,
    value: mandateSettingsToData(initialPolicy),
  });
  await send(s2.built, "launch Mandate Settings (cap 25 ADA, merchant only, propose_auth = tighten_guard)", s2.settings.address);

  // The Smart Wallet: spenders = { settings_bound_limit }, depositors = { the
  // library's asset_deposit_allow_list, empty: ADA-only deposits }, both registered in the mint.
  const minted = await mintMandateWallet({
    ...common,
    owner: net.owner.w,
    ownerKeyHash: net.owner.key,
    walletConfig: s1.settings,
    mandateSettings: s2.settings,
  });
  await send(minted.built, "mint the Smart Wallet (spenders = {settings_bound_limit}, depositors = {asset_deposit_allow_list []}, both registered)", minted.wallet.address);
  const dep = await depositToWallet({ ...common, wallet: minted.wallet, lovelace: WALLET_DEPOSIT });
  await send(dep, `deposit ${WALLET_DEPOSIT / ADA} ADA into the wallet`, minted.wallet.address);

  const w = minted.wallet;
  const record: Deployment = {
    network: net.kind,
    deployedAt: new Date().toISOString(),
    roles: { owner: net.owner.address, guardian: net.guardian.address, agent: net.agent.address, merchant: net.merchant, attacker: net.attacker },
    walletConfig: { params: s1.settings.params, policyId: s1.settings.policyId, address: s1.settings.address },
    mandateSettings: { params: s2.settings.params, policyId: s2.settings.policyId, address: s2.settings.address },
    guard: { hash: guard.hash, guardianKeyHash: net.guardian.key, ownerKeyHash: net.owner.key },
    wallet: { params: w.params, hash: w.hash, address: w.address, tokenName: w.tokenName, ruleHash: w.ruleHash, depositGuard: w.depositGuard !== undefined },
    initialPolicy: {
      maxLovelacePerPayment: initialPolicy.maxLovelacePerPayment.toString(),
      allowedRecipients: initialPolicy.allowedRecipients,
      expiresAt: initialPolicy.expiresAt.toString(),
    },
    steps,
  };
  const deployed = rebuild(record);
  // The rebuilt wallet must be the one on chain, permission set included.
  await requireDeployedWallet(net.provider, deployed.wallet);
  return deployed;
}

/** `docs/DEPLOYMENTS.md` from a preprod deployment record. */
export function deploymentsMarkdown(d: Deployment): string {
  const scan = (kind: "address" | "transaction" | "tokenPolicy", v: string) => `https://preprod.cardanoscan.io/${kind}/${v}`;
  const row = (what: string, v: string, link?: string) => `| ${what} | \`${v}\` |${link ? ` [view](${link})` : ""} |`;
  return [
    "# Deployments",
    "",
    `Cardano **preprod** (testnet). Deployed ${d.deployedAt} by \`just deploy-preprod\` (off-chain/src/demo/deploy.ts);`,
    "the machine-readable record, with every script parameter, is `off-chain/deployments/preprod.json`.",
    "",
    "## Scripts and tokens",
    "",
    "| What | Hash / address | Explorer |",
    "|---|---|---|",
    row("Mandate Smart Wallet (contracts-library `smart_wallet`) script hash", d.wallet.hash),
    row("Mandate Smart Wallet address", d.wallet.address, scan("address", d.wallet.address)),
    row("Wallet NFT asset name", d.wallet.tokenName),
    row("`settings_bound_limit` rule script hash (withdraw-0 spender)", d.wallet.ruleHash),
    row("Mandate Settings (`settings_typed`) policy id = script hash", d.mandateSettings.policyId, scan("tokenPolicy", d.mandateSettings.policyId)),
    row("Mandate Settings address", d.mandateSettings.address, scan("address", d.mandateSettings.address)),
    row("Settings #1 wallet config (`settings`) policy id", d.walletConfig.policyId, scan("tokenPolicy", d.walletConfig.policyId)),
    row("Settings #1 address", d.walletConfig.address, scan("address", d.walletConfig.address)),
    row("`tighten_guard` script hash (Mandate Settings `propose_auth`)", d.guard.hash),
    row("Settings NFT asset name (both instances)", SETTINGS_TOKEN_NAME),
    "",
    "## Initial mandate",
    "",
    `- cap: ${BigInt(d.initialPolicy.maxLovelacePerPayment) / ADA} ADA per payment`,
    `- allow-list: the merchant \`${d.roles.merchant}\``,
    `- expires: ${new Date(Number(d.initialPolicy.expiresAt)).toISOString()}`,
    `- apply delay: ${d.mandateSettings.params.applyDelay / 1000} s (a demo parameter; a production mandate would use hours)`,
    "",
    "## Roles (addresses only; keys never leave the owner's machine)",
    "",
    "| Role | Address |",
    "|---|---|",
    ...(["owner", "guardian", "agent", "merchant", "attacker"] as const).map((r) => `| ${r} | \`${d.roles[r]}\` |`),
    "",
    "## Deployment transactions",
    "",
    "| # | Step | Transaction |",
    "|---|---|---|",
    ...d.steps.map((s, i) => `| ${i + 1} | ${s.step} | [\`${s.tx.slice(0, 16)}…\`](${s.explorer ?? scan("transaction", s.tx)}) |`),
    "",
  ].join("\n");
}
