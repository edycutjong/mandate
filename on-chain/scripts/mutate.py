#!/usr/bin/env python3
"""Mutation test of Mandate's validators: do the Aiken tests notice a broken invariant?

Each mutant rewrites one snippet of the rule's source so that one invariant is
weakened or removed, runs `aiken check`, and restores the file. A mutant is
KILLED when at least one test fails, SURVIVED when every test still passes
(a hole in the test suite), and INVALID when it does not compile (a bug in the
mutant, not evidence either way).

Run from on-chain/:  python3 scripts/mutate.py   (or `just mutate`)
Only some mutants:   python3 scripts/mutate.py --only 46,47,48
"""

import json
import signal
import subprocess
import sys
from pathlib import Path

RULE = "lib/mandate_rule.ak"
SETTINGS = "lib/mandate_settings.ak"
VALIDATOR = "validators/settings_bound_limit.ak"
GUARD = "lib/tighten_guard_check.ak"
GUARD_VALIDATOR = "validators/tighten_guard.ak"

# (invariant, description, file, original snippet, replacement, occurrence)
MUTANTS = [
    ("I3", "cap off by one (allows cap + 1)", RULE,
     "> policy.max_lovelace_per_payment {", "> policy.max_lovelace_per_payment + 1 {", 1),
    ("I3", "cap check removed", RULE,
     "} else if wallet_outflow(self, wallet, wallet_token_name) >", "} else if False && wallet_outflow(self, wallet, wallet_token_name) >", 1),
    ("I3", "cap made strict (exact cap rejected)", RULE,
     "> policy.max_lovelace_per_payment {", ">= policy.max_lovelace_per_payment {", 1),
    ("I3", "outflow counts only the first wallet UTxO", RULE,
     "list.map(self.inputs, fn(input) { input.output }),\n    wallet,",
     "list.take(list.map(self.inputs, fn(input) { input.output }), 1),\n    wallet,", 1),
    ("I4", "recipient conservation removed", RULE,
     "} else if !recipients_conserved(", "} else if False && !recipients_conserved(", 1),
    ("I4", "reference inputs counted as agent funds", RULE,
     "let key_in = list.foldl(\n    self.inputs,",
     "let key_in = list.foldl(\n    list.concat(self.inputs, self.reference_inputs),", 1),
    ("I4", "script inputs counted as agent funds (cross-wallet double satisfaction)", RULE,
     "        Script(_) -> acc\n", "        Script(_) -> acc + assets.lovelace_of(input.output.value)\n", 1),
    ("I4", "fee not counted", RULE,
     "self.outputs,\n    self.fee,", "self.outputs,\n    0,", 1),
    ("I4", "any output at the wallet credential treated as wallet", RULE,
     "if is_wallet_utxo(output, wallet, wallet_token_name) || list.has(",
     "if output.address.payment_credential == wallet || list.has(", 1),
    ("I4", "allow-list matched on payment credential only", RULE,
     "list.has(\n        allowed,\n        output.address,\n      )",
     "list.any(\n        allowed,\n        fn(a) { a.payment_credential == output.address.payment_credential },\n      )", 1),
    ("I4", "reward withdrawals counted as agent funds", RULE,
     "  unapproved <= key_in\n",
     "  unapproved <= key_in + list.foldl(self.withdrawals, 0, fn(Pair(_, a), acc) { acc + a })\n", 1),
    ("I5", "hidden-outflow guard removed", RULE,
     "if !no_hidden_outflows(self) {", "if False {", 1),
    ("I5", "native-asset check removed", RULE,
     "} else if !native_assets_kept(self, wallet, wallet_token_name) {", "} else if False {", 1),
    ("I6", "decoy-input hygiene removed", RULE,
     "if !wallet_inputs_hygienic(self, wallet, wallet_token_name) {", "if False {", 1),
    ("I7", "unbounded validity accepted", RULE,
     "    _ -> None\n  }\n}", "    _ -> Some(True)\n  }\n}", 1),
    ("I7", "inclusive bound made strict (at-expiry rejected)", RULE,
     "Some(t <= expires_at)", "Some(t < expires_at)", 1),
    ("I7", "exclusive bound off by one", RULE,
     "Some(t - 1 <= expires_at)", "Some(t - 2 <= expires_at)", 1),
    ("I7", "expiry check ignored", RULE,
     "      Some(False) -> Some(Expired)\n", "      Some(False) -> None\n", 1),
    ("I1", "Settings address check removed", SETTINGS,
     "if input.output.address.payment_credential == Script(settings_policy) {", "if True {", 1),
    ("I1", "Settings read from spent inputs too", SETTINGS,
     "      self.reference_inputs,", "      list.concat(self.reference_inputs, self.inputs),", 1),
    ("I1", "missing Settings approved", RULE,
     "NotFound -> Some(MissingSettings)", "NotFound -> None", 1),
    ("I2", "zero cap admitted", SETTINGS,
     "if policy.max_lovelace_per_payment <= 0 {", "if policy.max_lovelace_per_payment < 0 {", 1),
    ("I2", "allow-list bound off by one (9 admitted)", SETTINGS,
     "size > max_recipients", "size > max_recipients + 1", 1),
    ("I2", "empty allow-list admitted", SETTINGS,
     "size < 1 ||", "size < 0 ||", 1),
    ("I2", "script recipients admitted", SETTINGS,
     "    Script(_) -> False\n", "    Script(_) -> True\n", 1),
    ("I2", "unparsable policy approved", RULE,
     "Invalid(defect) -> Some(InvalidPolicy(defect))", "Invalid(_) -> None", 1),
    ("I11", "pending next ignored", SETTINGS,
     "Valid(pending) -> Valid(stricter(current, pending))", "Valid(_pending) -> Valid(current)", 1),
    ("I11", "pending next replaces current (loosening binds early)", SETTINGS,
     "Valid(pending) -> Valid(stricter(current, pending))", "Valid(pending) -> Valid(pending)", 1),
    ("I11", "stricter takes the larger cap", SETTINGS,
     "  if a <= b {", "  if a >= b {", 1),
    ("I11", "allow-list union instead of intersection", SETTINGS,
     "fn(address) { list.has(b.allowed_recipients, address) },", "fn(_address) { True },", 1),
    ("I11", "malformed pending next ignored", SETTINGS,
     "            Invalid(defect) -> Invalid(defect)\n", "            Invalid(_) -> Valid(current)\n", 1),
    ("I8", "registration marker unchecked", VALIDATOR,
     "withdrawal.stateless_data_valid,", "fn(_) { True },", 1),
    ("I8", "other purposes accepted", VALIDATOR,
     "  else(_) {\n    fail\n  }", "  else(_) {\n    True\n  }", 1),
    ("all", "violations approved instead of failing", RULE,
     "Some(violation) -> fail message(violation)", "Some(_) -> True", 1),
    # I10 tighten_guard
    ("I10", "guardian may raise the cap", GUARD,
     "next.max_lovelace_per_payment <= base.max_lovelace_per_payment,",
     "next.max_lovelace_per_payment <= base.max_lovelace_per_payment + 1_000_000_000,", 1),
    ("I10", "guardian may add recipients", GUARD,
     "fn(address) { list.has(base.allowed_recipients, address) },", "fn(_address) { True },", 1),
    ("I10", "guardian may extend the expiry", GUARD,
     "next.expires_at <= base.expires_at,", "True,", 1),
    ("I10", "measured against current only (pending freeze can be undone)", GUARD,
     "Valid(p) -> InForce(stricter(current, p))", "Valid(_) -> InForce(current)", 1),
    ("I10", "guardian may replace a malformed pending proposal", GUARD,
     "Invalid(_) -> PendingInvalid", "Invalid(_) -> InForce(current)", 1),
    ("I10", "any signer accepted on the guardian path", GUARD,
     "} else if !list.has(self.extra_signatories, guardian) {", "} else if False {", 1),
    ("I10", "malformed proposal accepted", GUARD,
     "Invalid(_) -> Some(ProposalMalformed)", "Invalid(_) -> None", 1),
    ("I10", "guardian may close Settings", GUARD,
     "None -> Some(SettingsClosed)", "None -> None", 1),
    ("I10", "only the last input decides (decoy Settings launders)", GUARD,
     "when found is {\n            Some(_) -> found", "when None is {\n            Some(_) -> found", 1),
    ("I10", "guardian path approves without a Settings input", GUARD,
     "Some(NoSettingsInput)\n", "None\n", 1),
    ("I10", "any certificate accepted by publish", GUARD_VALIDATOR,
     "withdraw_zero.accept_registration(certificate)", "True", 1),
    ("I10", "refusals approved instead of failing", GUARD_VALIDATOR,
     "Some(refusal) -> fail tighten_guard_check.message(refusal)", "Some(_) -> True", 1),
    # P1g, devportal vulnerability classes (validators/vulnerability_classes.test.ak).
    ("I1", "Settings matched by policy only (other token name accepted)", SETTINGS,
     "has_nft_strict(input.output.value, settings_policy, settings_token_name)",
     "list.has(assets.policies(input.output.value), settings_policy)", 1),
    ("I1", "first reference input taken as the Settings (ordering)", SETTINGS,
     "has_nft_strict(input.output.value, settings_policy, settings_token_name)", "True", 1),
    ("I5", "native assets compared by policy set only (dust swap)", RULE,
     "assets.without_lovelace(wallet_in(self, wallet, wallet_token_name)) == assets.without_lovelace(",
     "assets.policies(wallet_in(self, wallet, wallet_token_name)) == assets.policies(", 1),
]


def run_check() -> tuple[str, int, int]:
    """Return (status, failed, total) of `aiken check`."""
    proc = subprocess.run(["aiken", "check"], capture_output=True, text=True)
    try:
        summary = json.loads(proc.stdout)["summary"]
    except (json.JSONDecodeError, KeyError):
        return "INVALID", 0, 0
    return ("KILLED" if summary["failed"] > 0 else "SURVIVED"), summary["failed"], summary["total"]


def apply(path: Path, original: str, replacement: str, occurrence: int) -> str:
    text = path.read_text()
    count = text.count(original)
    if count < occurrence:
        raise SystemExit(f"mutant snippet not found in {path}: {original!r}")
    index = -1
    for _ in range(occurrence):
        index = text.index(original, index + 1)
    path.write_text(text[:index] + replacement + text[index + len(original):])
    return text


def _terminate(signum, _frame):
    # Turn SIGTERM into an exception so the `finally` below restores the
    # mutated file instead of leaving a mutant in the source tree.
    raise SystemExit(128 + signum)


def main() -> int:
    signal.signal(signal.SIGTERM, _terminate)
    only = None
    if len(sys.argv) == 3 and sys.argv[1] == "--only":
        only = {int(n) for n in sys.argv[2].split(",")}
    status, failed, total = run_check()
    if status != "SURVIVED":
        print(f"baseline must be green first (status {status}, {failed} failing)")
        return 1
    missing = [n for n, m in enumerate(MUTANTS, 1) if m[3] not in Path(m[2]).read_text()]
    if missing:
        print(f"mutant snippets not found (source reformatted?): {missing}")
        return 1
    print(f"baseline: {total} checks green\n")
    print("| # | Invariant | Mutant | Result | Failing tests |")
    print("|---|---|---|---|---|")
    results = []
    for n, (inv, what, file, original, replacement, occurrence) in enumerate(MUTANTS, 1):
        if only is not None and n not in only:
            continue
        path = Path(file)
        saved = apply(path, original, replacement, occurrence)
        try:
            status, failed, total = run_check()
        finally:
            path.write_text(saved)
        results.append(status)
        print(f"| {n} | {inv} | {what} | {status} | {failed}/{total} |", flush=True)
    killed = results.count("KILLED")
    survived = results.count("SURVIVED")
    invalid = results.count("INVALID")
    print(f"\n{killed} killed, {survived} survived, {invalid} invalid of {len(results)} mutants")
    return 0 if survived == 0 and invalid == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
