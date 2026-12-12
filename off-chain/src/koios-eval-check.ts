// `just koios-eval-check`: does the preprod node-side
// evaluator (Ogmios `evaluateTransaction`, reached through Koios keyless)
// run the Mandate rule and hand back its trace? Needs no tADA and submits
// nothing: the one input is passed to Ogmios as `additionalUtxo`, an output it
// treats as unspent for this evaluation only. The build and the evaluation
// use preprod's live protocol parameters and Plutus V3 cost model.
//
// The transaction invokes `settings_bound_limit` (withdraw-0, script inline)
// with no Smart Wallet in it, so the rule script must refuse it. The first
// check to fail is the ContractsLibrary `reference_withdraw` wallet lookup
// compiled into the rule (its trace names `wallet_datum`), before Mandate's
// own I1-I11 checks: those need a real wallet and run in `just demo --preprod`.
// What this proves: Koios' preprod evaluator runs the rule script and
// `koiosEvaluate` reads the failing script and its traces (Ogmios code 3010),
// the same code path `just demo --preprod` uses as the arbiter for the Critic.

import { createHash } from "node:crypto";
import { MeshTxBuilder, resolveScriptHash, serializeRewardAddress } from "@meshsdk/core";
import { koiosEvaluate, type OgmiosUtxo } from "./demo/net.js";
import { mandateRuleScript, paymentKeyHash } from "./mandate/index.js";
import { createPreprodProvider, koiosTip, roleAddress } from "./preprod.js";

// A testnet key address to pay the fee from. The agent's address when its
// key file exists; it never has to be funded for this check.
const payer =
  roleAddress("agent") ??
  "addr_test1qp6ux6xe4ugr4arjhha4ayh80qekzukeasy63gr7zzr2v7k9gnywlx0gg09hfd5j0kcnfcf5njfmnn2g0s5scdw2f4rqsgzvnf";

// Rule parameters for the check only: any wallet/Settings identifiers work,
// because the Settings reference input is deliberately absent.
const hex28 = (tag: string) => createHash("sha256").update(tag).digest("hex").slice(0, 56);
const rule = mandateRuleScript({
  walletHash: hex28("mandate eval-check wallet"),
  walletTokenName: hex28("mandate eval-check wallet token"),
  settingsPolicy: hex28("mandate eval-check settings policy"),
  settingsTokenName: "",
});
const ruleHash = resolveScriptHash(rule.code, "V3");
const rewardAddress = serializeRewardAddress(ruleHash, true, 0);

// The evaluation-only input: an id that is no transaction on preprod.
const input: OgmiosUtxo = {
  transaction: { id: createHash("sha256").update("mandate eval-check input").digest("hex") },
  index: 0,
  address: payer,
  value: { ada: { lovelace: 20_000_000 } },
};
const amount = [{ unit: "lovelace", quantity: String(input.value.ada.lovelace) }];

// Preprod's live protocol parameters (fee, sizes, cost models) for the build;
// Ogmios evaluates with the network's own parameters regardless.
const params = await createPreprodProvider().provider.fetchProtocolParameters();
const tx = await new MeshTxBuilder({ params })
  .txIn(input.transaction.id, input.index, amount, payer)
  .withdrawalPlutusScriptV3()
  .withdrawal(rewardAddress, "0")
  .withdrawalScript(rule.code)
  .withdrawalRedeemerValue("")
  .txInCollateral(input.transaction.id, input.index, amount, payer)
  .requiredSignerHash(paymentKeyHash(payer))
  .changeAddress(payer)
  .complete();

const tip = await koiosTip();
console.log(`preprod tip (Koios keyless): epoch ${tip.epoch}, block ${tip.block}`);
console.log(`rule ${ruleHash} (${rule.code.length / 2} B), tx ${tx.length / 2} B, 1 evaluation-only input`);

const failures = await koiosEvaluate(tx, undefined, [input]);
for (const f of failures) {
  console.log(`  ${f.purpose}[${f.index}] ${f.error}`);
  for (const t of f.traces) console.log(`    trace: ${t}`);
}
// The only redeemer is the rule's withdrawal: it must be the failing script,
// with a trace.
const ruleFailed =
  failures.length === 1 && failures[0]!.purpose === "withdraw" && failures[0]!.index === 0 && failures[0]!.traces.length > 0;
if (!ruleFailed) {
  console.error("FAIL: expected exactly the rule's withdrawal to fail on preprod's evaluator, with a trace");
  process.exit(1);
}
console.log("PASS: preprod's evaluator ran the Mandate rule script and returned the failing script with its trace");
