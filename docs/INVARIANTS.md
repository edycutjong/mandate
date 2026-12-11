# Invariants and the tests that falsify them

Every invariant of `settings_bound_limit` (stated in
[`spec/mandate.md`](../spec/mandate.md), cited as `// I<n>` in
`on-chain/lib/mandate_rule.ak` and `on-chain/lib/mandate_settings.ak`) is paired
with tests that would fail if it were broken, and every attack class with a
negative test.

```
just test-on-chain                     # aiken check: 131 checks (124 Mandate + 7 scaffold gift card)
just -f on-chain/Justfile mutate       # 34 mutants, each weakening one invariant
```

## How a rejection is proven to be for the stated reason

Aiken `fail` tests pass on any error, so each negative scenario `x()` in
`on-chain/validators/settings_bound_limit.test.ak` has two tests:

- `fail_x`: the full validator's `withdraw` handler rejects the transaction;
- `reason_x`: the fixture is **ledger-balanced** (inputs + withdrawals =
  outputs + fee + donation + deposits) **and** `first_violation` returns exactly
  the expected `Violation`. A broken fixture or a different check firing first
  makes it fail.

The trace a rejection carries is `mandate_rule.message(violation)`
(`messages_distinct`: one per violation); the devnet e2e asserts it through
MeshJS evaluation.

Governance (I9) tests in `on-chain/validators/mandate_governance.test.ak` are
differential pairs: the same Settings transaction passes with the authorised
signer, or at the allowed time, and fails otherwise.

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
| I9 governed change | `pass_guardian_proposes_tightening`, `fail_agent_cannot_propose`, `fail_owner_cannot_propose`, `fail_propose_skips_apply_delay`, `pass_owner_applies_after_delay`, `fail_guardian_cannot_apply`, `fail_agent_cannot_apply`, `fail_owner_apply_before_delay`, `pass_owner_closes_settings`, `fail_agent_cannot_close_settings` |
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

## Mutation test

`on-chain/scripts/mutate.py` rewrites one snippet of the rule per mutant, runs
`aiken check`, and restores the file. A mutant is killed when at least one
test fails. Run on 2026-12-12: **34 killed, 0 survived, 0 invalid of 34**.

| # | Inv | Mutant | Failing tests (of 131) |
|---|---|---|---|
| 1 | I3 | cap off by one (allows cap + 1) | 3 |
| 2 | I3 | cap check removed | 11 |
| 3 | I3 | cap made strict (exact cap rejected) | 6 |
| 4 | I3 | outflow counts only the first wallet UTxO | 2 |
| 5 | I4 | recipient conservation removed | 27 |
| 6 | I4 | reference inputs counted as agent funds | 2 |
| 7 | I4 | script inputs counted as agent funds (cross-wallet double satisfaction) | 27 |
| 8 | I4 | fee not counted | 4 |
| 9 | I4 | any output at the wallet credential treated as wallet | 2 |
| 10 | I4 | allow-list matched on payment credential only | 2 |
| 11 | I4 | reward withdrawals counted as agent funds | 2 |
| 12 | I5 | hidden-outflow guard removed | 7 |
| 13 | I5 | native-asset check removed | 2 |
| 14 | I6 | decoy-input hygiene removed | 2 |
| 15 | I7 | unbounded validity accepted | 2 |
| 16 | I7 | inclusive bound made strict (at-expiry rejected) | 1 |
| 17 | I7 | exclusive bound off by one | 2 |
| 18 | I7 | expiry check ignored | 6 |
| 19 | I1 | Settings address check removed | 3 |
| 20 | I1 | Settings read from spent inputs too | 1 |
| 21 | I1 | missing Settings approved | 6 |
| 22 | I2 | zero cap admitted | 2 |
| 23 | I2 | allow-list bound off by one (9 admitted) | 1 |
| 24 | I2 | empty allow-list admitted | 1 |
| 25 | I2 | script recipients admitted | 2 |
| 26 | I2 | unparsable policy approved | 16 |
| 27 | I11 | pending next ignored | 6 |
| 28 | I11 | pending next replaces current (loosening binds early) | 3 |
| 29 | I11 | stricter takes the larger cap | 5 |
| 30 | I11 | allow-list union instead of intersection | 2 |
| 31 | I11 | malformed pending next ignored | 4 |
| 32 | I8 | registration marker unchecked | 1 |
| 33 | I8 | other purposes accepted | 1 |
| 34 | all | violations approved instead of failing | 39 |

Failing tests are counted out of the 131 checks of `aiken check`.

## Cost and size

- Script: 6,598 bytes with verbose traces (kept on purpose: the reason
  survives to the off-chain layer), 5,367 bytes with silent traces
  (`aiken build`, unparameterised `compiledCode`).
- Worst case for the bounded allow-list, `pass_allowlist_8_entries` (8 payees,
  paying the last one, Settings with nothing pending): 1,254,190 mem /
  431,481,011 cpu as reported by `aiken check`, which includes building the
  test fixture, so an upper bound. The per-transaction limit on preprod is
  17,500,000 mem / 10,000,000,000 cpu (Koios `epoch_params`, epoch 330:
  `max_tx_ex_mem`, `max_tx_ex_steps`): about 7 % of mem and 4 % of cpu, so the
  bound of 8 stays.
