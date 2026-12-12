# Invariants and the tests that falsify them

Every invariant of `settings_bound_limit` and `tighten_guard` (stated in
[`spec/mandate.md`](../spec/mandate.md), cited as `// I<n>` in
`on-chain/lib/mandate_rule.ak`, `on-chain/lib/mandate_settings.ak` and
`on-chain/lib/tighten_guard_check.ak`) is paired with tests that would fail if
it were broken, and every attack class with a negative Aiken test. Most
classes are exercised again end to end on a devnet (table below); A3c, A7, A8,
A10 and the A2 wrong-address and spent-not-referenced variants are covered in
Aiken only.

```
just test-on-chain                     # aiken check: 184 checks (113 rule + 12 governance + 33 tighten_guard + 9 stacked + 17 vulnerability classes)
just -f on-chain/Justfile mutate       # 48 mutants, each weakening one invariant
just test                              # the above, then 21 Yaci devnet e2e scenarios (off-chain/src/mandate.integration.test.ts)
```

`just test` skips the devnet scenarios when no Yaci devnet can be started;
`CARDANO_INIT_REQUIRE_DEVNET=1 just test` turns that into a failure, and is how
the counts in [`TEST-RESULTS.md`](TEST-RESULTS.md) were measured.

## How a rejection is proven to be for the stated reason

Aiken `fail` tests pass on any error, so each negative scenario `x()` in
`on-chain/validators/settings_bound_limit.test.ak` has two tests:

- `fail_<x>`: the full validator's `withdraw` handler rejects the transaction;
- `reason_<x>`: the fixture is **ledger-balanced** (inputs + withdrawals =
  outputs + fee + donation + deposits) **and** `first_violation` returns exactly
  the expected `Violation`. A broken fixture or a different check firing first
  makes it fail.

The trace a rejection carries is `mandate_rule.message(violation)`
(`messages_distinct`: one per violation); the devnet e2e asserts it through
MeshJS evaluation.

Governance (I9) tests in `on-chain/validators/mandate_governance.test.ak` are
differential pairs: the same Settings transaction passes with the authorised
signer, or at the allowed time, and fails otherwise.

`tighten_guard` (I10) tests in `on-chain/validators/tighten_guard.test.ak`
follow the same pattern: each `reason_*` asserts the exact `Refusal` of
`tighten_guard_check.refusal` on a propose-shaped transaction, next to a
`pass_*` twin that differs only in the field the refusal names; `fail_*` run
the validator itself.

## Invariant → tests

| Inv | Tests (`pass_*` approve; `fail_*`/`reason_*` reject) |
|---|---|
| I1 authentic Settings | `fail_without_settings_reference`, `fail_lookalike_settings_at_wrong_address` (Day-0 name of the wrong-address case), `reason_missing_settings`, `fail_forged_settings_wrong_policy`, `reason_forged_settings_wrong_policy`, `fail_settings_nft_at_wrong_address`, `reason_settings_not_authentic`, `fail_settings_spent_not_referenced`, `reason_settings_spent_not_referenced`, `reason_settings_datum_hash` |
| I2 fail closed on schema | `fail_malformed_datum`, `reason_malformed_datum`, `reason_unwrapped_policy`, `reason_settings_datum_not_settings`, `fail_zero_cap`, `reason_zero_cap`, `reason_negative_cap`, `fail_empty_allowlist`, `reason_empty_allowlist`, `fail_allowlist_over_8`, `reason_allowlist_over_8`, `pass_allowlist_8_entries`, `fail_allowlist_script_recipient`, `reason_allowlist_script_recipient` |
| I3 per-payment cap | `pass_within_cap`, `reason_none_within_cap`, `pass_exact_cap`, `reason_none_exact_cap`, `fail_cap_plus_one`, `reason_cap_plus_one`, `fail_over_cap`, `reason_over_cap`, `pass_split_between_two_allowed`, `reason_split_over_cap_in_total`, `pass_sums_all_wallet_outputs`, `reason_two_wallet_utxos_sum_over_cap` |
| I4 recipient conservation | `fail_recipient_not_allowed`, `fail_drain_to_attacker`, `fail_allowed_payment_cred_wrong_stake`, `fail_change_bypass_to_attacker`, `fail_extra_output_to_agent_funded_by_wallet`, `fail_fee_funded_by_wallet`, `fail_reference_input_ada_not_agent_funds`, `fail_key_reference_input_not_agent_funds`, `fail_script_input_not_agent_funds`, `fail_cross_wallet_double_satisfaction`, `fail_nftless_output_at_wallet_credential`, `fail_reward_withdrawal_funds_agent_change` (each with its `reason_*`, e.g. `reason_nftless_output_at_wallet_credential`), `pass_agent_change_from_own_inputs`, `reason_none_agent_change_from_own_inputs`, `pass_with_reward_withdrawal`, `reason_none_with_reward_withdrawal` |
| I5 no other value leaves | `fail_treasury_donation`, `fail_proposal_deposit`, `fail_registration_deposit`, `fail_native_asset_leaves` (each with its `reason_*`), `reason_hidden_outflow_breaks_conservation` (I4 alone would approve it), `pass_delegation_certificate` |
| I6 wallet-input hygiene | `fail_decoy_wallet_address_input`, `reason_decoy_wallet_address_input`, `fail_double_satisfaction_second_wallet`, `reason_double_satisfaction_second_wallet` |
| I7 expiry | `fail_unbounded_validity`, `reason_unbounded_validity`, `pass_upper_at_expiry`, `fail_upper_after_expiry`, `reason_upper_after_expiry`, `pass_exclusive_upper_one_after_expiry`, `fail_exclusive_upper_two_after_expiry`, `reason_exclusive_upper_two_after_expiry` |
| I8 stateless registration, purpose dispatch | `pass_register_zero_data`, `fail_register_nonzero_data`, `fail_publish_delegation_certificate`, `pass_unregister_when_removed`, `fail_unregister_while_still_listed`, `fail_withdraw_data_changed`, `fail_withdraw_wrong_credential`, `fail_withdraw_key_credential`, `fail_wrong_purpose` |
| I9 governed change (the library's key-auth checks; as deployed, propose_auth is the guard, see I10) | `pass_guardian_proposes_tightening`, `fail_agent_cannot_propose`, `fail_owner_cannot_propose`, `fail_propose_skips_apply_delay`, `pass_owner_applies_after_delay`, `fail_guardian_cannot_apply`, `fail_agent_cannot_apply`, `fail_owner_apply_before_delay`, `pass_owner_closes_settings`, `fail_agent_cannot_close_settings`, `fail_guardian_cannot_close_settings` |
| I10 tighten-only guardian (`tighten_guard`) | `pass_guardian_tightens_cap`, `pass_guardian_keeps_cap_equal`, `pass_guardian_freezes`, `pass_guardian_drops_recipient`, `reason_guardian_raises_cap`, `reason_guardian_adds_recipient`, `reason_guardian_extends_expiry`, `reason_guardian_malformed_proposal`, `reason_guardian_empty_allow_list`, `reason_guardian_cannot_undo_pending_freeze`, `pass_guardian_overwrites_pending_with_tighter`, `reason_guardian_cannot_replace_malformed_pending`, `pass_owner_replaces_malformed_pending`, `reason_guardian_malformed_current`, `pass_guardian_without_settings_input`, `reason_guardian_cannot_close`, `reason_guardian_no_proposal`, `reason_guardian_unreadable_settings`, `reason_decoy_settings_cannot_launder`, `pass_decoy_twin_both_tightened`, `pass_owner_raises_cap`, `reason_agent_cannot_propose`, `pass_validator_guardian_tightens`, `fail_validator_guardian_loosens`, `fail_validator_unsigned`, `pass_publish_registers`, `fail_publish_unregisters`, `fail_publish_delegates`; as deployed (the library's `validate_propose` with `propose_auth = Script(tighten_guard)`, on the same transaction as the guard): `pass_deployed_guardian_tightens`, `reason_deployed_guardian_loosens_only_guard_refuses`, `pass_deployed_owner_loosens`, `fail_deployed_proposal_without_the_guard` |
| I11 ratchet | `pass_no_pending_uses_current`, `fail_pending_tighter_cap_binds_now`, `reason_pending_tighter_cap_binds_now`, `pass_pending_looser_cap_ignored`, `reason_pending_looser_cap_ignored`, `fail_recipient_dropped_by_pending`, `fail_recipient_added_by_pending_not_yet`, `reason_recipient_added_by_pending_not_yet`, `fail_after_tighten`, `reason_after_tighten` (the same tightening once applied), `fail_freeze_by_pending_expiry`, `fail_malformed_pending_next`, `reason_zero_cap_pending_next`, `pass_shape_only_value_admitted_but_rule_fails_closed` |
| Traces | `messages_distinct` (one trace per violation), `message_over_cap` (the text the e2e asserts) |

## Attack class → negative test

| Class | Attack | Negative test(s) |
|---|---|---|
| A1 | Double satisfaction: a second wallet (same script with another NFT, or another script hash), any other script input, or an NFT-less decoy shares one payment between two rules | `reason_double_satisfaction_second_wallet`, `reason_cross_wallet_double_satisfaction`, `reason_script_input_not_agent_funds`, `reason_decoy_wallet_address_input` |
| A2 | Forged Settings: look-alike NFT under another policy; real NFT at the wrong address; Settings spent instead of referenced | `reason_forged_settings_wrong_policy`, `reason_settings_not_authentic`, `reason_settings_spent_not_referenced` |
| A3 | Ungoverned cap / allow-list change | `fail_agent_cannot_propose`, `fail_owner_cannot_propose`, `fail_guardian_cannot_apply`, `fail_agent_cannot_apply`, `fail_owner_apply_before_delay`, `fail_agent_cannot_close_settings` |
| A3b | Racing the apply delay: draining under the old cap while a tightening waits | `reason_pending_tighter_cap_binds_now`, `reason_recipient_dropped_by_pending`, `reason_freeze_by_pending_expiry` |
| A3c | Stranded payout to an allow-listed script address | `reason_allowlist_script_recipient` |
| A4 | Over-cap payment at the boundary | `reason_cap_plus_one` (`pass_exact_cap` on the other side) |
| A5 | Payment to a non-allow-listed recipient | `reason_recipient_not_allowed`, `reason_drain_to_attacker`, `reason_allowed_payment_cred_wrong_stake` |
| A6 | Change-output bypass | `reason_change_bypass_to_attacker`, `reason_extra_output_to_agent_funded_by_wallet`, `reason_fee_funded_by_wallet`, `reason_reference_input_ada_not_agent_funds`, `reason_key_reference_input_not_agent_funds`, `reason_reward_withdrawal_funds_agent_change` |
| A7 | Hidden outflows | `reason_treasury_donation`, `reason_proposal_deposit`, `reason_registration_deposit` |
| A8 | Native-asset smuggling | `reason_native_asset_leaves` |
| A9 | Expired or unbounded validity | `reason_unbounded_validity`, `reason_upper_after_expiry`, `reason_exclusive_upper_two_after_expiry` |
| A10 | Malformed or oversized Settings | `reason_malformed_datum`, `reason_allowlist_over_8`, `reason_malformed_pending_next` |
| A11 | A guardian key loosens the mandate (raises the cap, adds a recipient, extends the expiry, undoes its own freeze, proposes a malformed policy, replaces a malformed pending proposal, launders through a decoy Settings; closing Settings is refused by I9 because close needs `apply_auth`, the owner key, and the guard refuses it too) | `reason_guardian_raises_cap`, `reason_guardian_adds_recipient`, `reason_guardian_extends_expiry`, `reason_guardian_cannot_undo_pending_freeze`, `reason_guardian_malformed_proposal`, `reason_guardian_cannot_replace_malformed_pending`, `reason_decoy_settings_cannot_launder`, `fail_guardian_cannot_close_settings` (I9), `reason_guardian_cannot_close` |

## Vulnerability classes

The Cardano developer portal's smart-contract vulnerability reference
(double satisfaction, missing UTxO authentication, unchecked inputs, time
handling, token security, staking and certificates, resource exhaustion,
evaluation and grinding), mapped to where Mandate handles each one. Tests in
`on-chain/validators/vulnerability_classes.test.ak` (`VC`) were added for the
cases the invariant suite above did not already name; `SBL` is
`on-chain/validators/settings_bound_limit.test.ak`.

| Class | Case | How Mandate handles it | Tests (file:line) |
|---|---|---|---|
| Double satisfaction | one payee output counted by two scripts | I4 credits only KEY inputs as the agent's funds; I6 refuses every NFT-less input at the wallet credential; I3 sums every wallet UTxO | SBL:592 `reason_double_satisfaction_second_wallet`, SBL:635 `reason_cross_wallet_double_satisfaction`, SBL:551 `reason_decoy_wallet_address_input`; devnet e2e A1 |
| Missing UTxO authentication | forged Settings | I1: the Settings NFT (policy AND name, quantity exactly 1) at the Settings validator's own address, read from a reference input | SBL:814 `reason_forged_settings_wrong_policy`, SBL:844 `reason_settings_not_authentic`, SBL:865 `reason_settings_spent_not_referenced` |
| Unchecked inputs: other token name | a token of the Settings policy under another name; another wallet's NFT of the same script | the lookup matches policy and name; a wallet UTxO needs this wallet's NFT | VC:89 `reason_settings_other_token_name`, VC:93 `fail_settings_other_token_name`, SBL:592 (wallet `wallet-b`) |
| Unchecked inputs: arbitrary datum | malformed or unexpected Settings datum | I2 fails closed on any schema or bound defect | SBL:889 `reason_malformed_datum`, SBL:974 `reason_allowlist_over_8` |
| Unchecked inputs: other redeemer | a redeemer value that selects a weaker path | the rule ignores its redeemer | VC:100 `pass_any_redeemer_same_verdict`, VC:105 `fail_any_redeemer_over_cap` |
| Unchecked inputs: missed input validation | a second wallet UTxO or decoy input slips past "the" input | the rule never reads "the" input: I3/I4/I5 fold over every input and output, I6 checks every input at the wallet credential | SBL:592, SBL:551 |
| Unchecked inputs: signature domain separation | a signed message replayed in another context | not applicable: the rule verifies no off-chain signed message (spend authority is the ledger's `extra_signatories`, checked by the library's M-of-N floor) | none |
| Time handling | validity range used the wrong way round | I7 reads the UPPER bound (the latest moment the tx can be valid), inclusive and exclusive bounds handled; an unbounded upper bound is refused; the lower bound may be anything | SBL:730 `reason_unbounded_validity`, SBL:752 `reason_upper_after_expiry`, SBL:772 `reason_exclusive_upper_two_after_expiry`, VC:184 `pass_unbounded_lower_bound`, VC:188 `reason_unbounded_lower_bound_cap_still_binds` |
| Token security: value handling | tokens leave the wallet; part of a token amount is swapped out | I5: the wallet's non-ADA value is equal on both legs (full `Value` equality, not a policy set) | SBL:523 `reason_native_asset_leaves`, VC:235 `reason_foreign_dust_taken_out`, VC:240 `reason_foreign_dust_partly_taken_out` |
| Token security: dust | someone deposits foreign tokens into the wallet | the rule keeps working: dust rides along on the continuation (see the liveness note below) | VC:227 `pass_foreign_dust_rides_along`, VC:231 `reason_none_foreign_dust_rides_along` |
| Token security: infinite mint | an unbounded mint under a trusted policy | not applicable to the rule: Mandate mints nothing; the wallet NFT and the Settings NFT are the library's one-shot mints | none |
| Staking and certificates | rule registered with state, delegated, or unregistered while listed; value leaves through deposits or donations | I8 (publish accepts only the stateless registration and the unregistration when the rule leaves the wallet); I5 refuses treasury donations, proposal and registration deposits | SBL:1172 `fail_register_nonzero_data`, SBL:1176 `fail_publish_delegation_certificate`, SBL:415 `reason_treasury_donation`, SBL:453 `reason_proposal_deposit`, SBL:475 `reason_registration_deposit` |
| Staking: insufficient staking control | the continuation re-stakes the wallet to an attacker key | the rule identifies wallet UTxOs by payment credential + NFT; the library's wallet core pins the continuation to the input's FULL address (`checks.ak` `validate_spend_continuation`: `output.address == old_address`). The tests run that library check on the same payment. The wallet sits at an enterprise script address (no stake part) | VC:284 `pass_core_keeps_wallet_address`, VC:288 `core_refuses_restaked_wallet_continuation`, VC:296 `wallet_fixture_has_no_stake_part` |
| Resource exhaustion: unbounded datum | an oversized allow-list makes every spend too expensive | I2 bounds the allow-list to 8 and fails closed above it; 8 entries cost about 7 % of preprod's per-tx memory (below) | SBL:974 `reason_allowlist_over_8`, SBL:984 `pass_allowlist_8_entries` |
| Resource exhaustion: unbounded inputs | many inputs or outputs | each fold is linear in the transaction, whose size the ledger caps (16,384 bytes); the agent builds and pays for its own transaction | none (bounded by the ledger) |
| Evaluation and grinding: lazy evaluation | a check that is written but never evaluated | every check is live: each of the 48 mutants below removes or weakens one check and at least one test fails | mutation test below |
| Evaluation and grinding: hash grinding on ordering | the submitter orders inputs (tx ids) so a check sees the wrong UTxO | no check depends on input or reference-input order or index: a look-alike Settings listed first is skipped; reordered inputs and outputs give the same verdict | VC:137 `reason_none_lookalike_listed_before_real_settings`, VC:141 `reason_lookalike_first_does_not_relax_cap`, VC:155 `reason_none_reordered_inputs_outputs`, VC:159 `reason_reordered_over_cap` |

Liveness only, documented rather than fixed (no path moves wallet funds):

- **Deposits and contention.** The wallet is minted with no `depositors`, so the
  library's `Deposit` (`checks.ak` `validate_deposit`) needs no signature: anyone
  can spend the wallet UTxO into a continuation holding at least as much value. The devnet e2e shows it: a key that is neither owner nor member deposits
  1 ADA, and the agent's next payment settles against the new UTxO.
  Value cannot leave that way, but a third party can add foreign tokens (more
  min-ADA, larger transactions) or consume the UTxO ahead of the agent's
  payment, which then has to be rebuilt. The stock mitigation is a depositor
  rule (the library's `asset_deposit_allow_list`); v1 does not configure one.
- **Settings contention.** Every propose or apply spends the Mandate Settings
  UTxO, so an agent payment built against the old one fails (its reference
  input is gone) and is rebuilt. A guardian key spamming proposals delays
  payments; it cannot loosen anything (I10).
- **Owner-written datum size.** The owner can propose an arbitrarily large
  datum; the rule decodes it before the size bound refuses it, so an absurd
  owner proposal can make spends fail for lack of budget. The owner is trusted
  with the wallet anyway (it is the wallet's admin).

## Stacking with the library's period limit

Mandate's cap is per payment. A wallet can also list the library's stock,
stateful `lovelace_spending_period_limit` as a second spender: the Smart Wallet
runs every entry of `spenders`, so both must approve each spend. Mandate bounds
each payment and its payees (governed, tighten-only); the period limit bounds
the sum per fixed period (its `{period, acc_spend}` state advances in the
wallet datum, which Mandate's I8 check tolerates because it reads only its own
marker).

- Aiken (`on-chain/validators/stacked_period_limit.test.ak`, 9 tests): both
  scripts run on the same ledger-balanced transactions: first and second
  payment of a day pass both; a 12 ADA payment under the 25 ADA cap that takes
  the day to 32 ADA of a 30 ADA budget passes Mandate and fails the period
  limit; an understated `acc_spend` in the continuation fails the period limit;
  the next day resets the budget; 26 ADA within a loose budget and 10 ADA to an
  unlisted payee pass the period limit and fail Mandate (`OverCap`,
  `UnapprovedOutflow`).
- Devnet e2e (last scenario of `off-chain/src/mandate.integration.test.ts`): a
  wallet minted with `spenders = {settings_bound_limit, lovelace_spending_period_limit
  20 ADA/day}` settles two 8 ADA payments (state `acc_spend = 16 ADA`), then
  a third 8 ADA payment, under the 10 ADA cap in force, is refused: submitted
  unevaluated, the node reports exactly one failing script, the period limit's
  reward credential; Mandate's rule passes on the same transaction. A 12 ADA
  payment is refused by Mandate's rule with `mandate: payment exceeds the
  per-payment cap`.
- Off-chain: `mintMandateWallet({ periodLimit })` adds the second spender;
  `agentPaymentParts` advances its state and keeps the validity range inside
  one period. The demo wallet does not use it.

## Mutation test

`on-chain/scripts/mutate.py` rewrites one snippet of a validator per mutant,
runs `aiken check`, and restores the file. A mutant is killed when at least one
test fails. Run on 2026-12-12: **48 killed, 0 survived, 0 invalid of 48** (mutants 35-45
weaken `tighten_guard`; 46-48 were added with the vulnerability-class tests).

| # | Inv | Mutant | Failing tests (of 184) |
|---|---|---|---|
| 1 | I3 | cap off by one (allows cap + 1) | 3 |
| 2 | I3 | cap check removed | 16 |
| 3 | I3 | cap made strict (exact cap rejected) | 6 |
| 4 | I3 | outflow counts only the first wallet UTxO | 4 |
| 5 | I4 | recipient conservation removed | 29 |
| 6 | I4 | reference inputs counted as agent funds | 2 |
| 7 | I4 | script inputs counted as agent funds (cross-wallet double satisfaction) | 29 |
| 8 | I4 | fee not counted | 4 |
| 9 | I4 | any output at the wallet credential treated as wallet | 2 |
| 10 | I4 | allow-list matched on payment credential only | 2 |
| 11 | I4 | reward withdrawals counted as agent funds | 2 |
| 12 | I5 | hidden-outflow guard removed | 7 |
| 13 | I5 | native-asset check removed | 4 |
| 14 | I6 | decoy-input hygiene removed | 2 |
| 15 | I7 | unbounded validity accepted | 2 |
| 16 | I7 | inclusive bound made strict (at-expiry rejected) | 1 |
| 17 | I7 | exclusive bound off by one | 2 |
| 18 | I7 | expiry check ignored | 6 |
| 19 | I1 | Settings address check removed | 3 |
| 20 | I1 | Settings read from spent inputs too | 1 |
| 21 | I1 | missing Settings approved | 8 |
| 22 | I2 | zero cap admitted | 5 |
| 23 | I2 | allow-list bound off by one (9 admitted) | 1 |
| 24 | I2 | empty allow-list admitted | 2 |
| 25 | I2 | script recipients admitted | 2 |
| 26 | I2 | unparsable policy approved | 16 |
| 27 | I11 | pending next ignored | 6 |
| 28 | I11 | pending next replaces current (loosening binds early) | 3 |
| 29 | I11 | stricter takes the larger cap | 6 |
| 30 | I11 | allow-list union instead of intersection | 2 |
| 31 | I11 | malformed pending next ignored | 4 |
| 32 | I8 | registration marker unchecked | 1 |
| 33 | I8 | other purposes accepted | 1 |
| 34 | all | violations approved instead of failing | 42 |
| 35 | I10 | guardian may raise the cap | 4 |
| 36 | I10 | guardian may add recipients | 1 |
| 37 | I10 | guardian may extend the expiry | 2 |
| 38 | I10 | measured against current only (pending freeze can be undone) | 1 |
| 39 | I10 | guardian may replace a malformed pending proposal | 1 |
| 40 | I10 | any signer accepted on the guardian path | 2 |
| 41 | I10 | malformed proposal accepted | 2 |
| 42 | I10 | guardian may close Settings | 1 |
| 43 | I10 | only the last input decides (decoy Settings launders) | 14 |
| 44 | I10 | any certificate accepted by publish | 2 |
| 45 | I10 | refusals approved instead of failing | 2 |
| 46 | I1 | Settings matched by policy only (other token name accepted) | 2 |
| 47 | I1 | first reference input taken as the Settings (ordering) | 5 |
| 48 | I5 | native assets compared by policy set only (dust swap) | 1 |

Failing tests are counted out of the 184 checks of `aiken check`.

## End to end on a Yaci devnet

`off-chain/src/mandate.integration.test.ts` runs under `just test` against a
throwaway Yaci devnet: fresh owner, guardian, agent, merchant and attacker
wallets; Settings #1 (wallet config), the `tighten_guard` stake registration,
Mandate Settings #2 (25 ADA cap, merchant allow-listed, `propose_auth =
Script(tighten_guard)`, 10 s apply delay) and two Mandate wallets, all built
from the library's MeshJS parts. Rejections are asserted at up to three layers:

1. **Local evaluation** (Mesh): the build fails and the failing script's trace
   is the expected reason. Mesh stops at the first failing script.
2. **The node** (`ledgerVerdict`): the same transaction, built without
   evaluation and submitted, is refused with `ValidationTagMismatch (IsValid
   True)`; the ledger names the failing script credentials.
3. **The node-side evaluator** (`nodeEvaluation`: Yaci Store → Ogmios
   `EvaluateTx`): EVERY failing script with its own traces.

| Scenario (test name, abridged) | Class | Asserted |
|---|---|---|
| settles a legitimate 12 ADA payment | — | settles; the wallet lost exactly 12 ADA (the agent paid the fee from its own key inputs) |
| A5 payment to a non-allow-listed address | A5 | trace `wallet funds reach a non-allow-listed address` |
| A6 change-output bypass (5 ADA paid, 15 ADA skimmed into the agent's change; 20 ADA net, under the cap) | A6 | trace; only the rule fails (the stock wallet validator accepts the skim); node names `RewardingScript (ScriptCredential <rule>)`; Ogmios: the rule's trace |
| A4 40 ADA over the 25 ADA cap | A4 | trace `payment exceeds the per-payment cap`; node names the rule; Ogmios: the trace |
| A2 no Mandate Settings reference input | A2 | trace `no Mandate Settings reference input` |
| A2 a look-alike Settings the agent launched itself (1000 ADA cap, attacker allow-listed) | A2 | trace `no Mandate Settings reference input` |
| A1 two Mandate wallets lose 20 ADA each, one 20 ADA merchant output (reference scripts: four inline scripts exceed 16 KB) | A1 | trace; node names BOTH rules and neither wallet validator; Ogmios: both rules' traces |
| A1 NFT-less decoy at the wallet address, without a datum / with a copy of the wallet datum | A1 | locally the stock wallet validator fails first; node and Ogmios: the wallet validator AND the rule, with `wallet-address input without the wallet NFT` |
| A3 the agent proposes through the guard / with its own key as `propose_auth` | A3 | guard trace `neither the owner nor the guardian signed` / the Settings validator refuses |
| I10 the guardian proposes a looser cap | A11 | guard trace `the guardian may only tighten the mandate`; node names the guard; Ogmios: the trace |
| I11 an owner-proposed looser cap (50 ADA) is pending | A3b | 40 ADA still refused by the cap |
| I11 a guardian tightening to 10 ADA is pending | A3b | 12 ADA refused before any apply |
| A3 the owner applies before `next_apply` (the SDK's own client-side check bypassed) | A3 | the Settings validator refuses, locally and at the node |
| A3 after the delay, the guardian applies / the agent applies / the agent closes / the guardian closes | A3 | the Settings validator refuses each |
| the owner applies the tightening | I9 | `current` = 10 ADA; 12 ADA refused, 8 ADA settles |
| I11 freeze: the guardian proposes `expires_at = now` | A3b | 5 ADA refused, trace `mandate expired` |
| I10 the guardian re-proposes the old expiry over its freeze | A11 | guard trace `the guardian may only tighten the mandate` |
| I10 the owner overwrites the freeze (current policy, cap + 1 lovelace) | I10 | an 8 ADA payment settles again |
| stacked wallet (`spenders` = rule + stock `lovelace_spending_period_limit`, 20 ADA/day): two 8 ADA payments, then a third | stacking | two settle; the third (day total 24 ADA, under the 10 ADA cap) is refused by the node with exactly one failing script, the period limit's; 12 ADA refused by the rule (`payment exceeds the per-payment cap`) |
| a key that is neither owner nor member deposits 1 ADA (no `depositors` configured) | liveness note | the deposit settles and the wallet grows by 1 ADA; the agent's next 8 ADA payment settles |

The library's Settings validator carries no traces, so its refusals are
asserted by the failing part (the Settings `SPEND`); each has a passing twin in
the same run (the guardian's propose, the owner's apply after the delay).

## Cost and size

- `tighten_guard`: 3,124 bytes (verbose traces, unparameterised).
- `settings_bound_limit`: 6,598 bytes with verbose traces (kept on purpose: the reason
  survives to the off-chain layer), 5,367 bytes with silent traces
  (`aiken build`, unparameterised `compiledCode`).
- Worst case for the bounded allow-list, `pass_allowlist_8_entries` (8 payees,
  paying the last one, Settings with nothing pending): 1,254,190 mem /
  431,481,011 cpu as reported by `aiken check`, which includes building the
  test fixture, so an upper bound. The per-transaction limit on preprod is
  17,500,000 mem / 10,000,000,000 cpu (Koios `epoch_params`, epoch 330:
  `max_tx_ex_mem`, `max_tx_ex_steps`): about 7 % of mem and 4 % of cpu, so the
  bound of 8 stays.
