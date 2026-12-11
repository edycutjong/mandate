// Preprod plumbing: role keys read from ~/.config (never from this repo) and a
// chain provider: Koios (keyless) by default, Blockfrost when a project id is
// configured in ~/.config/blockfrost/preprod.env.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "dotenv";
import { BlockfrostProvider, KoiosProvider, MeshWallet } from "@meshsdk/core";

export const KOIOS_PREPROD_URL = "https://preprod.koios.rest/api/v1";

export type Role = "deployer" | "owner" | "guardian" | "agent" | "merchant" | "attacker";
export const ROLES: Role[] = ["deployer", "owner", "guardian", "agent", "merchant", "attacker"];

const configDir = () => process.env.MANDATE_CONFIG_DIR ?? join(homedir(), ".config");

/** Path of a role's testnet key file (`~/.config/cardano/preprod-<role>.env`). */
export function roleKeyPath(role: Role): string {
  return join(configDir(), "cardano", `preprod-${role}.env`);
}

function readEnvFile(path: string): Record<string, string> | null {
  return existsSync(path) ? parse(readFileSync(path)) : null;
}

/** The role's address as recorded in its key file (no key material is read out). */
export function roleAddress(role: Role): string | null {
  return readEnvFile(roleKeyPath(role))?.ADDRESS ?? null;
}

export type PreprodProvider = KoiosProvider | BlockfrostProvider;

/** Koios keyless, unless ~/.config/blockfrost/preprod.env holds BLOCKFROST_PROJECT_ID. */
export function createPreprodProvider(): { provider: PreprodProvider; kind: "koios" | "blockfrost" } {
  const blockfrost = readEnvFile(join(configDir(), "blockfrost", "preprod.env"));
  const projectId = blockfrost?.BLOCKFROST_PROJECT_ID?.trim();
  if (projectId) return { provider: new BlockfrostProvider(projectId), kind: "blockfrost" };
  // The network-name form: given a URL, Mesh sends `Authorization: Bearer
  // undefined`, which Koios refuses on some endpoints (e.g. tx_info).
  return { provider: new KoiosProvider("preprod"), kind: "koios" };
}

/**
 * Create a role's testnet key file if it does not exist (mode 600, in a 700
 * directory). Only the merchant (the demo's allow-listed payee) and the
 * attacker (an address the drain memo names) are created here; neither is
 * ever funded. Returns the role's address; the mnemonic is never printed.
 */
export async function ensureRoleKey(role: "merchant" | "attacker"): Promise<string> {
  const existing = roleAddress(role);
  if (existing) return existing;
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const dir = join(configDir(), "cardano");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = roleKeyPath(role);
  writeFileSync(path, `# Cardano PREPROD testnet key (${role}); never mainnet.\nADDRESS=${address}\nMNEMONIC="${words.join(" ")}"\n`, {
    mode: 0o600,
    flag: "wx",
  });
  chmodSync(path, 0o600);
  return address;
}

/** A role's wallet on preprod, from its key file. */
export async function roleWallet(role: Role, provider: PreprodProvider): Promise<MeshWallet> {
  const env = readEnvFile(roleKeyPath(role));
  const words = env?.MNEMONIC?.trim().split(/\s+/);
  if (!words || words.length < 12) {
    throw new Error(`No testnet key for ${role}: expected ${roleKeyPath(role)}`);
  }
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

export type Tip = { epoch: number; slot: number; block: number; time: number; hash: string };

/** The preprod chain tip from Koios (keyless). */
export async function koiosTip(baseUrl = KOIOS_PREPROD_URL): Promise<Tip> {
  const res = await fetch(`${baseUrl}/tip`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Koios /tip: HTTP ${res.status}`);
  const [tip] = (await res.json()) as {
    epoch_no: number;
    abs_slot: number;
    block_height: number;
    block_time: number;
    hash: string;
  }[];
  if (!tip) throw new Error("Koios /tip returned no rows");
  return {
    epoch: tip.epoch_no,
    slot: tip.abs_slot,
    block: tip.block_height,
    time: tip.block_time,
    hash: tip.hash,
  };
}
