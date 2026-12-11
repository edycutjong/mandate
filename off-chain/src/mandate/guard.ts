// I10 tighten-only guardian: our `tighten_guard` withdraw-0 script, used as
// Mandate Settings' `propose_auth`. A proposal is authorised when the guard
// runs as a withdrawal in the same transaction (contracts-library
// `is_authorized` for a script credential) and approves: the owner signed, or
// the guardian signed and the proposal only tightens the policy in force.

import {
  applyParamsToScript,
  type BuiltTx,
  type NetworkInput,
  type PlutusScript,
  resolveScriptHash,
  type TxWallet,
} from "@meshsdk/core";
import {
  type Credential,
  registerWithdrawalScript,
  type ScriptAuthorizer,
  SETTINGS_TOKEN_NAME,
} from "@contracts-library/meshjs";
import { buildTx, bundledValidator, type Provider } from "./chain.js";

export type TightenGuard = {
  script: PlutusScript;
  hash: string;
  /** The Settings `propose_auth` credential: `Script(hash)`. */
  credential: Credential;
  /** How `proposeParts` invokes the guard (inline script, unit redeemer). */
  authorizer: ScriptAuthorizer;
};

/** The guard with its parameters (guardian, owner, Settings token name) applied. */
export function tightenGuard(p: { guardianKeyHash: string; ownerKeyHash: string }): TightenGuard {
  // With one key in both roles the guard would approve every guardian proposal.
  if (p.guardianKeyHash === p.ownerKeyHash) throw new Error("the guardian and the owner must be different keys");
  const script: PlutusScript = {
    code: applyParamsToScript(
      bundledValidator("tighten_guard.withdraw"),
      [p.guardianKeyHash, p.ownerKeyHash, SETTINGS_TOKEN_NAME],
      "Mesh",
    ),
    version: "V3",
  };
  const hash = resolveScriptHash(script.code, script.version);
  return {
    script,
    hash,
    credential: { kind: "script", hash },
    authorizer: { scriptCbor: script.code },
  };
}

/**
 * Register the guard's stake credential (its `publish` handler accepts only
 * this registration), so it can run as a withdraw-0.
 */
export async function registerTightenGuard(o: {
  provider: Provider;
  network: NetworkInput;
  payer: TxWallet;
  guard: TightenGuard;
}): Promise<BuiltTx> {
  return buildTx({ ...o, parts: [registerWithdrawalScript(o.guard.script)] });
}
