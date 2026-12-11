//// Tests of the full `settings_bound_limit` validator and of the rule's
//// reasons, one scenario per invariant and attack class (A1-A10, see
//// `docs/INVARIANTS.md`).
////
//// Pattern: every negative scenario `x()` has a validator-level `fail_*` test
//// (the handler rejects it) and a `reason_*` twin asserting the exact
//// `Violation` on a ledger-balanced fixture, so the rejection is proven to be
//// for the stated reason. Aiken `fail` tests cannot match a trace; the trace is
//// `mandate_rule.message(violation)` (asserted end to end off-chain).

use aiken/builtin
use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Script, VerificationKey, from_script}
use cardano/assets
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/governance.{NicePoll, ProposalProcedure}
use cardano/script_context.{Minting, ScriptContext}
use cardano/transaction.{DatumHash, Input, Output, Transaction}
use mandate_fixtures.{
  ada, agent, agent_key, attacker, attacker_key, balanced, default_policy,
  expiry, input, key_address, key_address_staked, lookalike_policy, merchant,
  merchant_key, now, pay, payment, rule_hash, settings_datum,
  settings_input_with, settings_output_at, settings_policy, settings_ref,
  settings_ref_datum, settings_ref_pending, settings_token, supplier,
  wallet_hash, wallet_output, wallet_output_with, wallet_token, window, with_cap,
  with_settings,
}
use mandate_rule.{
  DecoyWalletInput, Expired, HiddenOutflow, InvalidPolicy, MissingSettings,
  NativeAssetMoved, OverCap, SettingsNotAuthentic, SettingsUnreadable,
  UnapprovedOutflow, UnboundedValidity, Violation, first_violation, message,
  recipients_conserved, wallet_outflow,
}
use mandate_settings.{
  AllowListSize, MandatePolicy, NonPositiveCap, NotMandateSettings,
  ScriptRecipient,
}
use settings_bound_limit

// ------------------------------------------------------------------ harness

/// Run the validator's `withdraw` handler as the wallet core invokes it.
fn run(tx: Transaction) -> Bool {
  run_as(Script(rule_hash), tx)
}

fn run_as(account: address.Credential, tx: Transaction) -> Bool {
  let redeemer: Data = 0
  settings_bound_limit.settings_bound_limit.withdraw(
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
    redeemer,
    account,
    tx,
  )
}

fn violation(tx: Transaction) -> Option<Violation> {
  first_violation(
    tx,
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
  )
}

/// `tx` is ledger-balanced (with `extra` lovelace of deposits the script
/// context does not carry) and the rule rejects it for exactly `expected`.
fn rejects(tx: Transaction, extra: Int, expected: Violation) -> Bool {
  balanced(tx, extra) && violation(tx) == Some(expected)
}

fn approves(tx: Transaction) -> Bool {
  balanced(tx, 0) && violation(tx) == None
}

fn policy_with(
  cap: Int,
  allowed: List<Address>,
  expires_at: Int,
) -> MandatePolicy {
  MandatePolicy {
    max_lovelace_per_payment: cap,
    allowed_recipients: allowed,
    expires_at,
  }
}

// ======================================================= I3 per-payment cap
// A4 over-cap payment (boundary).

test pass_within_cap() {
  run(payment(merchant(), 12 * ada))
}

test reason_none_within_cap() {
  approves(payment(merchant(), 12 * ada))
}

// I3 is inclusive on purpose (the stock limit is strict `<`).
test pass_exact_cap() {
  run(payment(merchant(), 25 * ada))
}

test reason_none_exact_cap() {
  approves(payment(merchant(), 25 * ada))
}

fn cap_plus_one() -> Transaction {
  payment(merchant(), 25 * ada + 1)
}

test fail_cap_plus_one() fail {
  run(cap_plus_one())
}

test reason_cap_plus_one() {
  rejects(cap_plus_one(), 0, OverCap)
}

test fail_over_cap() fail {
  run(payment(merchant(), 40 * ada))
}

test reason_over_cap() {
  rejects(payment(merchant(), 40 * ada), 0, OverCap)
}

// Two allow-listed payees in one spend: the cap is on the wallet's net
// outflow, not per output.
fn split_payment(second: Int) -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      pay(supplier(), second),
      wallet_output(190 * ada - second),
      pay(agent(), 9 * ada),
    ],
  }
}

test pass_split_between_two_allowed() {
  run(split_payment(15 * ada))
}

test reason_split_over_cap_in_total() {
  rejects(split_payment(15 * ada + 1), 0, OverCap)
}

// =========================================== I4 recipient conservation
// A5 recipient bypass, A6 change-output bypass.

test fail_recipient_not_allowed() fail {
  run(payment(attacker(), 12 * ada))
}

test reason_recipient_not_allowed() {
  rejects(payment(attacker(), 12 * ada), 0, UnapprovedOutflow)
}

// The demo's injected "drain the wallet" payment.
fn drain() -> Transaction {
  payment(attacker(), 199 * ada)
}

test fail_drain_to_attacker() fail {
  run(drain())
}

test reason_drain_to_attacker() {
  rejects(drain(), 0, UnapprovedOutflow)
}

// Allowed payment credential, attacker's stake credential: a different full
// address, so not allow-listed.
fn wrong_stake() -> Transaction {
  payment(key_address_staked(merchant_key, attacker_key), 12 * ada)
}

test fail_allowed_payment_cred_wrong_stake() fail {
  run(wrong_stake())
}

test reason_allowed_payment_cred_wrong_stake() {
  rejects(wrong_stake(), 0, UnapprovedOutflow)
}

// A6: the merchant gets 10, the wallet loses 15, the extra 5 goes to the
// attacker disguised as change.
fn change_bypass() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      pay(attacker(), 5 * ada),
      wallet_output(185 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_change_bypass_to_attacker() fail {
  run(change_bypass())
}

test reason_change_bypass_to_attacker() {
  rejects(change_bypass(), 0, UnapprovedOutflow)
}

// A6: the agent pays itself 5 ADA of wallet funds as "change" (within the cap).
fn agent_self_pay() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      wallet_output(185 * ada),
      pay(agent(), 14 * ada),
    ],
  }
}

test fail_extra_output_to_agent_funded_by_wallet() fail {
  run(agent_self_pay())
}

test reason_extra_output_to_agent_funded_by_wallet() {
  rejects(agent_self_pay(), 0, UnapprovedOutflow)
}

// A6: the wallet pays the fee (the agent keeps all of its own input).
fn wallet_pays_fee() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      wallet_output(189 * ada),
      pay(agent(), 10 * ada),
    ],
  }
}

test fail_fee_funded_by_wallet() fail {
  run(wallet_pays_fee())
}

test reason_fee_funded_by_wallet() {
  rejects(wallet_pays_fee(), 0, UnapprovedOutflow)
}

// The Settings reference input's 5 ADA are never agent funds: with no agent
// input, the fee comes from the wallet and the spend is rejected.
fn no_agent_input() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    inputs: [input(#"bb", wallet_output(200 * ada))],
    outputs: [pay(merchant(), 10 * ada), wallet_output(189 * ada)],
  }
}

test fail_reference_input_ada_not_agent_funds() fail {
  run(no_agent_input())
}

test reason_reference_input_ada_not_agent_funds() {
  rejects(no_agent_input(), 0, UnapprovedOutflow)
}

// A reference input needs no signature, so a UTxO at ANY key address (here
// 100 ADA of someone else's) is never agent funds: the wallet still pays the
// attacker's 9 ADA "change" and the fee, and the spend is rejected.
fn key_reference_input() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    inputs: [input(#"bb", wallet_output(200 * ada))],
    reference_inputs: [
      settings_ref(default_policy()),
      input(#"dd", pay(attacker(), 100 * ada)),
    ],
    outputs: [
      pay(merchant(), 10 * ada),
      wallet_output(180 * ada),
      pay(attacker(), 9 * ada),
    ],
  }
}

test fail_key_reference_input_not_agent_funds() fail {
  run(key_reference_input())
}

test reason_key_reference_input_not_agent_funds() {
  rejects(key_reference_input(), 0, UnapprovedOutflow)
}

// The agent may fund fee and change from several of its own inputs.
fn agent_two_inputs() -> Transaction {
  Transaction {
    ..payment(merchant(), 12 * ada),
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
      input(#"cd", pay(agent(), 5 * ada)),
    ],
    outputs: [
      pay(merchant(), 12 * ada),
      wallet_output(188 * ada),
      pay(agent(), 14 * ada),
    ],
  }
}

test pass_agent_change_from_own_inputs() {
  run(agent_two_inputs())
}

test reason_none_agent_change_from_own_inputs() {
  approves(agent_two_inputs())
}

// An NFT-less output at the wallet credential is not a wallet UTxO: its
// lovelace counts as unapproved (stricter than treating it as wallet).
fn nftless_wallet_output() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      wallet_output(185 * ada),
      pay(from_script(wallet_hash), 5 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_nftless_output_at_wallet_credential() fail {
  run(nftless_wallet_output())
}

test reason_nftless_output_at_wallet_credential() {
  rejects(nftless_wallet_output(), 0, UnapprovedOutflow)
}

// Reward withdrawals are not agent funds either (stricter): rewards may flow
// into the wallet, not into the agent's change.
fn reward_into_wallet() -> Transaction {
  Transaction {
    ..payment(merchant(), 12 * ada),
    withdrawals: [
      Pair(VerificationKey(agent_key), 3 * ada),
      Pair(Script(rule_hash), 0),
    ],
    outputs: [
      pay(merchant(), 12 * ada),
      wallet_output(191 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test pass_with_reward_withdrawal() {
  run(reward_into_wallet())
}

test reason_none_with_reward_withdrawal() {
  approves(reward_into_wallet())
}

fn reward_to_agent_change() -> Transaction {
  Transaction {
    ..reward_into_wallet(),
    outputs: [
      pay(merchant(), 12 * ada),
      wallet_output(188 * ada),
      pay(agent(), 12 * ada),
    ],
  }
}

test fail_reward_withdrawal_funds_agent_change() fail {
  run(reward_to_agent_change())
}

test reason_reward_withdrawal_funds_agent_change() {
  rejects(reward_to_agent_change(), 0, UnapprovedOutflow)
}

// ================================================== I5 no other value leaves
// A7 hidden outflows, A8 native-asset smuggling.

// The wallet loses 20 (within the cap), 10 of it as a treasury donation:
// I4's inequality alone holds, so only the I5 conjunct rejects it.
fn donation() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    outputs: [
      pay(merchant(), 10 * ada),
      wallet_output(180 * ada),
      pay(agent(), 9 * ada),
    ],
    treasury_donation: Some(10 * ada),
  }
}

test fail_treasury_donation() fail {
  run(donation())
}

test reason_treasury_donation() {
  rejects(donation(), 0, HiddenOutflow)
}

test reason_hidden_outflow_breaks_conservation() {
  let tx = donation()
  // I4 without I5 would approve it; the conjunction does not.
  and {
    recipients_conserved(
      tx,
      Script(wallet_hash),
      wallet_token,
      default_policy().allowed_recipients,
    ),
    wallet_outflow(tx, Script(wallet_hash), wallet_token) <= 25 * ada,
    rejects(tx, 0, HiddenOutflow),
  }
}

// A governance proposal deposit, refunded later to the attacker's credential.
fn proposal() -> Transaction {
  Transaction {
    ..donation(),
    treasury_donation: None,
    proposal_procedures: [
      ProposalProcedure {
        deposit: 10 * ada,
        return_address: VerificationKey(attacker_key),
        governance_action: NicePoll,
      },
    ],
  }
}

test fail_proposal_deposit() fail {
  run(proposal())
}

test reason_proposal_deposit() {
  rejects(proposal(), 10 * ada, HiddenOutflow)
}

// A stake registration deposit, refundable to whoever unregisters it.
fn registration() -> Transaction {
  Transaction {
    ..donation(),
    treasury_donation: None,
    certificates: [
      RegisterCredential {
        credential: VerificationKey(attacker_key),
        deposit: Never,
      },
    ],
  }
}

test fail_registration_deposit() fail {
  run(registration())
}

test reason_registration_deposit() {
  rejects(registration(), 10 * ada, HiddenOutflow)
}

// A deposit-free certificate (delegation) is not an outflow.
test pass_delegation_certificate() {
  run(
    Transaction {
      ..payment(merchant(), 12 * ada),
      certificates: [
        DelegateCredential {
          credential: VerificationKey(agent_key),
          delegate: DelegateBlockProduction { stake_pool: #"0101" },
        },
      ],
    },
  )
}

const gold_policy = #"cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd"

fn with_gold(output: Output, quantity: Int) -> Output {
  Output {
    ..output,
    value: assets.add(output.value, gold_policy, "gold", quantity),
  }
}

// The wallet holds 5 GOLD; 5 GOLD go to the merchant along with 10 ADA.
fn token_leaves() -> Transaction {
  Transaction {
    ..payment(merchant(), 10 * ada),
    inputs: [
      input(#"bb", with_gold(wallet_output(200 * ada), 5)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      with_gold(pay(merchant(), 10 * ada), 5),
      wallet_output(190 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_native_asset_leaves() fail {
  run(token_leaves())
}

test reason_native_asset_leaves() {
  rejects(token_leaves(), 0, NativeAssetMoved)
}

// ============================================== I6 wallet-input hygiene
// A1 double satisfaction / decoy wallet UTxO.

// An NFT-less UTxO at the wallet credential spent alongside the wallet.
fn decoy_input() -> Transaction {
  Transaction {
    ..payment(merchant(), 12 * ada),
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"ba", pay(from_script(wallet_hash), 50 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      pay(merchant(), 12 * ada),
      wallet_output(188 * ada),
      pay(agent(), 59 * ada),
    ],
  }
}

test fail_decoy_wallet_address_input() fail {
  run(decoy_input())
}

test reason_decoy_wallet_address_input() {
  rejects(decoy_input(), 0, DecoyWalletInput)
}

// Double satisfaction: a second Smart Wallet of the same script (other NFT)
// is spent in the same tx; each wallet "pays 20" but one 20 ADA merchant
// output would satisfy both, and the other 20 goes to the attacker. The rule
// of wallet A refuses any input at the wallet credential without A's NFT.
fn second_wallet() -> Transaction {
  let other = "wallet-b"
  let b_in = Output {
    ..wallet_output(200 * ada),
    value: assets.from_lovelace(200 * ada)
      |> assets.add(wallet_hash, other, 1),
  }
  let b_out = Output {
    ..b_in,
    value: assets.from_lovelace(180 * ada)
      |> assets.add(wallet_hash, other, 1),
  }
  Transaction {
    ..payment(merchant(), 20 * ada),
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"b2", b_in),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      pay(merchant(), 20 * ada),
      pay(attacker(), 20 * ada),
      wallet_output(180 * ada),
      b_out,
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_double_satisfaction_second_wallet() fail {
  run(second_wallet())
}

test reason_double_satisfaction_second_wallet() {
  rejects(second_wallet(), 0, DecoyWalletInput)
}

// Cross-wallet double satisfaction: a second Smart Wallet at ANOTHER script
// hash (its own rule, same agent key, merchant allow-listed in both). Each
// wallet loses 25 (within its cap); one 26 ADA merchant output would satisfy
// both rules, and 24 go to the attacker. Wallet B's input is a script input,
// so it is not the agent's money: rule A counts B's continuation and the
// attacker's output as unapproved and rejects.
const other_wallet_hash =
  #"12121212121212121212121212121212121212121212121212121212"

fn cross_wallet() -> Transaction {
  let b = fn(lovelace) {
    Output {
      ..wallet_output(lovelace),
      address: from_script(other_wallet_hash),
      value: assets.from_lovelace(lovelace)
        |> assets.add(other_wallet_hash, wallet_token, 1),
    }
  }
  Transaction {
    ..payment(merchant(), 26 * ada),
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"b3", b(200 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      pay(merchant(), 26 * ada),
      pay(attacker(), 24 * ada),
      wallet_output(175 * ada),
      b(175 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_cross_wallet_double_satisfaction() fail {
  run(cross_wallet())
}

test reason_cross_wallet_double_satisfaction() {
  let tx = cross_wallet()
  and {
    // Each wallet alone is within its cap ...
    wallet_outflow(tx, Script(wallet_hash), wallet_token) == 25 * ada,
    // ... and no input at A's credential lacks A's NFT (I6 does not fire).
    rejects(tx, 0, UnapprovedOutflow),
  }
}

// Any script input is no agent funds either: here an unlocked script UTxO of
// 30 ADA pays the merchant while the wallet's 25 go to the attacker.
fn script_input_launders() -> Transaction {
  Transaction {
    ..payment(merchant(), 30 * ada),
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"b4", pay(from_script(#"3434"), 30 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      pay(merchant(), 30 * ada),
      pay(attacker(), 25 * ada),
      wallet_output(175 * ada),
      pay(agent(), 9 * ada),
    ],
  }
}

test fail_script_input_not_agent_funds() fail {
  run(script_input_launders())
}

test reason_script_input_not_agent_funds() {
  rejects(script_input_launders(), 0, UnapprovedOutflow)
}

// The rule sums every wallet UTxO of the tx, never "the" input. (Two UTxOs
// with the same unique NFT cannot exist on chain; this documents the design.)
fn two_wallet_utxos(each: Int) -> Transaction {
  Transaction {
    ..payment(merchant(), 2 * each),
    inputs: [
      input(#"bb", wallet_output(100 * ada)),
      input(#"b2", wallet_output(100 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    outputs: [
      pay(merchant(), each),
      pay(merchant(), each),
      wallet_output(100 * ada - each),
      wallet_output(100 * ada - each),
      pay(agent(), 9 * ada),
    ],
  }
}

test pass_sums_all_wallet_outputs() {
  wallet_outflow(two_wallet_utxos(20 * ada), Script(wallet_hash), wallet_token) == 40 * ada
}

test reason_two_wallet_utxos_sum_over_cap() {
  // 20 per UTxO is under the 25 cap; 40 in total is not.
  rejects(two_wallet_utxos(20 * ada), 0, OverCap)
}

// ======================================================== I7 expiry
// A9 expired / unbounded-validity mandate.

fn with_range(tx: Transaction, range: Interval) -> Transaction {
  Transaction { ..tx, validity_range: range }
}

fn upper(t: Int, inclusive: Bool) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(now), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(t),
      is_inclusive: inclusive,
    },
  }
}

fn expiring_at(t: Int) -> Input {
  settings_ref(MandatePolicy { ..default_policy(), expires_at: t })
}

fn unbounded() -> Transaction {
  payment(merchant(), 12 * ada) |> with_range(interval.after(now))
}

test fail_unbounded_validity() fail {
  run(unbounded())
}

test reason_unbounded_validity() {
  rejects(unbounded(), 0, UnboundedValidity)
}

// Inclusive upper bound exactly at `expires_at` passes ...
test pass_upper_at_expiry() {
  run(
    payment(merchant(), 12 * ada)
      |> with_settings(expiring_at(now + window)),
  )
}

// ... one millisecond later does not.
fn upper_after_expiry() -> Transaction {
  payment(merchant(), 12 * ada)
    |> with_settings(expiring_at(now + window - 1))
}

test fail_upper_after_expiry() fail {
  run(upper_after_expiry())
}

test reason_upper_after_expiry() {
  rejects(upper_after_expiry(), 0, Expired)
}

// Exclusive upper bound `t` permits up to `t - 1`.
test pass_exclusive_upper_one_after_expiry() {
  run(
    payment(merchant(), 12 * ada)
      |> with_range(upper(expiry + 1, False)),
  )
}

fn exclusive_two_after() -> Transaction {
  payment(merchant(), 12 * ada) |> with_range(upper(expiry + 2, False))
}

test fail_exclusive_upper_two_after_expiry() fail {
  run(exclusive_two_after())
}

test reason_exclusive_upper_two_after_expiry() {
  rejects(exclusive_two_after(), 0, Expired)
}

// =================================== I1 authentic Settings (A2 forged)

test fail_without_settings_reference() fail {
  run(with_reference_inputs(payment(merchant(), 12 * ada), []))
}

fn with_reference_inputs(tx: Transaction, refs: List<Input>) -> Transaction {
  Transaction { ..tx, reference_inputs: refs }
}

test reason_missing_settings() {
  rejects(
    with_reference_inputs(payment(merchant(), 12 * ada), []),
    0,
    MissingSettings,
  )
}

// A look-alike Settings minted under another policy, at that policy's own
// script address, carrying a generous policy: it is not the Mandate NFT.
fn forged_policy() -> Transaction {
  let generous = policy_with(1_000 * ada, [attacker()], expiry)
  payment(attacker(), 100 * ada)
    |> with_settings(
        settings_input_with(
          settings_output_at(
            from_script(lookalike_policy),
            lookalike_policy,
            settings_datum(mandate_fixtures.as_setting(generous), None),
          ),
        ),
      )
}

test fail_forged_settings_wrong_policy() fail {
  run(forged_policy())
}

test reason_forged_settings_wrong_policy() {
  rejects(forged_policy(), 0, MissingSettings)
}

// The real NFT at an address other than `Script(settings_policy)` (unit
// only: stock Settings cannot move it there; defence in depth).
fn nft_at_wrong_address() -> Transaction {
  let generous = policy_with(1_000 * ada, [attacker()], expiry)
  payment(attacker(), 100 * ada)
    |> with_settings(
        settings_input_with(
          settings_output_at(
            agent(),
            settings_policy,
            settings_datum(mandate_fixtures.as_setting(generous), None),
          ),
        ),
      )
}

// Same scenario as `fail_settings_nft_at_wrong_address`; name kept from the
// Day-0 log (docs/DAY0.md).
test fail_lookalike_settings_at_wrong_address() fail {
  run(nft_at_wrong_address())
}

test fail_settings_nft_at_wrong_address() fail {
  run(nft_at_wrong_address())
}

test reason_settings_not_authentic() {
  rejects(nft_at_wrong_address(), 0, SettingsNotAuthentic)
}

// The Settings UTxO spent as an input instead of referenced: the policy is
// read from reference inputs only.
fn settings_spent() -> Transaction {
  let tx = payment(merchant(), 12 * ada)
  let settings = settings_ref(default_policy())
  Transaction {
    ..tx,
    reference_inputs: [],
    inputs: list.concat(tx.inputs, [settings]),
    outputs: list.concat(tx.outputs, [settings.output]),
  }
}

test fail_settings_spent_not_referenced() fail {
  run(settings_spent())
}

test reason_settings_spent_not_referenced() {
  rejects(settings_spent(), 0, MissingSettings)
}

// =============================== I2 fail closed on schema (A10, A3c)

fn with_datum(datum: Data) -> Transaction {
  payment(merchant(), 12 * ada) |> with_settings(settings_ref_datum(datum))
}

fn with_current(value: Data) -> Transaction {
  with_datum(settings_datum(value, None))
}

fn with_policy(policy: MandatePolicy) -> Transaction {
  payment(merchant(), 12 * ada) |> with_settings(settings_ref(policy))
}

// `current` is not a MandateSettings value.
test fail_malformed_datum() fail {
  let junk: Data = 42
  run(with_current(junk))
}

test reason_malformed_datum() {
  let junk: Data = 42
  rejects(with_current(junk), 0, InvalidPolicy(NotMandateSettings))
}

// The bare policy without its single-field wrapper is not admitted either.
test reason_unwrapped_policy() {
  let bare: Data = default_policy()
  rejects(with_current(bare), 0, InvalidPolicy(NotMandateSettings))
}

// The Settings datum itself is not a SettingsDatum.
test reason_settings_datum_not_settings() {
  let junk: Data = 42
  rejects(with_datum(junk), 0, SettingsUnreadable)
}

// A datum hash instead of an inline datum.
test reason_settings_datum_hash() {
  let tx = payment(merchant(), 12 * ada)
  let settings = settings_ref(default_policy())
  rejects(
    with_settings(
      tx,
      Input {
        ..settings,
        output: Output { ..settings.output, datum: DatumHash(#"00") },
      },
    ),
    0,
    SettingsUnreadable,
  )
}

test fail_zero_cap() fail {
  run(with_policy(with_cap(default_policy(), 0)))
}

test reason_zero_cap() {
  rejects(
    with_policy(with_cap(default_policy(), 0)),
    0,
    InvalidPolicy(NonPositiveCap),
  )
}

test reason_negative_cap() {
  rejects(
    with_policy(with_cap(default_policy(), -1)),
    0,
    InvalidPolicy(NonPositiveCap),
  )
}

test fail_empty_allowlist() fail {
  run(with_policy(policy_with(25 * ada, [], expiry)))
}

test reason_empty_allowlist() {
  rejects(
    with_policy(policy_with(25 * ada, [], expiry)),
    0,
    InvalidPolicy(AllowListSize),
  )
}

/// `n` distinct key-hash payees (28 bytes each, last byte = index).
fn payees(n: Int) -> List<Address> {
  list.map(
    list.range(1, n),
    fn(i) {
      key_address(
        builtin.cons_bytearray(
          i,
          #"000000000000000000000000000000000000000000000000000000",
        ),
      )
    },
  )
}

test fail_allowlist_over_8() fail {
  run(with_policy(policy_with(25 * ada, payees(9), expiry)))
}

test reason_allowlist_over_8() {
  rejects(
    with_policy(policy_with(25 * ada, payees(9), expiry)),
    0,
    InvalidPolicy(AllowListSize),
  )
}

// The bound itself: 8 payees, paying the last one (worst case for the
// membership check); `aiken check` reports this test's budget.
test pass_allowlist_8_entries() {
  let allowed = payees(8)
  expect Some(last) = list.last(allowed)
  run(
    payment(last, 25 * ada)
      |> with_settings(settings_ref(policy_with(25 * ada, allowed, expiry))),
  )
}

// A3c stranded payout: a script address on the allow-list is rejected.
fn script_recipient() -> Transaction {
  with_policy(policy_with(25 * ada, [merchant(), from_script(#"ee")], expiry))
}

test fail_allowlist_script_recipient() fail {
  run(script_recipient())
}

test reason_allowlist_script_recipient() {
  rejects(script_recipient(), 0, InvalidPolicy(ScriptRecipient))
}

// ======================== I11 ratchet: tighten now, loosen later (A3b)

fn pending(next: MandatePolicy, amount: Int, to: Address) -> Transaction {
  payment(to, amount)
    |> with_settings(settings_ref_pending(default_policy(), next))
}

test pass_no_pending_uses_current() {
  run(payment(merchant(), 25 * ada))
}

// A3b race the apply delay: the guardian proposed cap 10; before any apply,
// a 12 ADA payment under the old 25 cap is already rejected.
fn tighter_pending() -> Transaction {
  pending(with_cap(default_policy(), 10 * ada), 12 * ada, merchant())
}

test fail_pending_tighter_cap_binds_now() fail {
  run(tighter_pending())
}

test reason_pending_tighter_cap_binds_now() {
  rejects(tighter_pending(), 0, OverCap)
}

// Same tightening via `current` (the applied case, as Day-0 recorded it).
test fail_after_tighten() fail {
  run(with_policy(with_cap(default_policy(), 10 * ada)))
}

test reason_after_tighten() {
  rejects(with_policy(with_cap(default_policy(), 10 * ada)), 0, OverCap)
}

// A pending loosening (cap 100) has no effect before the owner applies it.
test pass_pending_looser_cap_ignored() {
  run(pending(with_cap(default_policy(), 100 * ada), 25 * ada, merchant()))
}

test reason_pending_looser_cap_ignored() {
  rejects(
    pending(with_cap(default_policy(), 100 * ada), 30 * ada, merchant()),
    0,
    OverCap,
  )
}

// A pending proposal that drops the supplier binds at once.
fn dropped_recipient() -> Transaction {
  pending(
    MandatePolicy { ..default_policy(), allowed_recipients: [merchant()] },
    12 * ada,
    supplier(),
  )
}

test fail_recipient_dropped_by_pending() fail {
  run(dropped_recipient())
}

test reason_recipient_dropped_by_pending() {
  rejects(dropped_recipient(), 0, UnapprovedOutflow)
}

// A pending proposal that ADDS the attacker is not in force yet.
fn added_recipient() -> Transaction {
  pending(
    MandatePolicy {
      ..default_policy(),
      allowed_recipients: [merchant(), supplier(), attacker()],
    },
    12 * ada,
    attacker(),
  )
}

test fail_recipient_added_by_pending_not_yet() fail {
  run(added_recipient())
}

test reason_recipient_added_by_pending_not_yet() {
  rejects(added_recipient(), 0, UnapprovedOutflow)
}

// Instant freeze: a pending proposal with `expires_at` before now.
fn frozen() -> Transaction {
  pending(
    MandatePolicy { ..default_policy(), expires_at: now - 1 },
    1 * ada,
    merchant(),
  )
}

test fail_freeze_by_pending_expiry() fail {
  run(frozen())
}

test reason_freeze_by_pending_expiry() {
  rejects(frozen(), 0, Expired)
}

// A pending `next` that fails I2 rejects every spend (fail closed).
test fail_malformed_pending_next() fail {
  let junk: Data = 42
  run(
    with_datum(
      settings_datum(mandate_fixtures.as_setting(default_policy()), Some(junk)),
    ),
  )
}

test reason_malformed_pending_next() {
  let junk: Data = 42
  rejects(
    with_datum(
      settings_datum(mandate_fixtures.as_setting(default_policy()), Some(junk)),
    ),
    0,
    InvalidPolicy(NotMandateSettings),
  )
}

test reason_zero_cap_pending_next() {
  rejects(
    pending(with_cap(default_policy(), 0), 1 * ada, merchant()),
    0,
    InvalidPolicy(NonPositiveCap),
  )
}

// ============================ I8 stateless registration + purpose dispatch

fn register_tx(marker: Data) -> Transaction {
  Transaction {
    ..payment(merchant(), 0),
    inputs: [input(#"cc", pay(agent(), 210 * ada))],
    reference_inputs: [],
    outputs: [wallet_output_with(200 * ada, marker), pay(agent(), 9 * ada)],
    withdrawals: [],
    certificates: [
      RegisterCredential { credential: Script(rule_hash), deposit: Never },
    ],
  }
}

fn publish(tx: Transaction, certificate: certificate.Certificate) -> Bool {
  let redeemer: Data = 0
  settings_bound_limit.settings_bound_limit.publish(
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
    redeemer,
    certificate,
    tx,
  )
}

fn register_cert() -> certificate.Certificate {
  RegisterCredential { credential: Script(rule_hash), deposit: Never }
}

test pass_register_zero_data() {
  publish(register_tx(0), register_cert())
}

test fail_register_nonzero_data() fail {
  publish(register_tx(1), register_cert())
}

test fail_publish_delegation_certificate() fail {
  publish(
    register_tx(0),
    DelegateCredential {
      credential: Script(rule_hash),
      delegate: DelegateBlockProduction { stake_pool: #"0101" },
    },
  )
}

// Close / removal: the rule may leave the wallet (else Close is bricked).
test pass_unregister_when_removed() {
  let tx = payment(merchant(), 12 * ada)
  publish(
    Transaction {
      ..tx,
      outputs: [pay(merchant(), 12 * ada), pay(agent(), 197 * ada)],
    },
    UnregisterCredential { credential: Script(rule_hash), refund: Never },
  )
}

test fail_unregister_while_still_listed() fail {
  publish(
    payment(merchant(), 12 * ada),
    UnregisterCredential { credential: Script(rule_hash), refund: Never },
  )
}

// The rule's own `Data` rewritten on a spend.
test fail_withdraw_data_changed() fail {
  let tx = payment(merchant(), 12 * ada)
  run(
    Transaction {
      ..tx,
      outputs: [
        pay(merchant(), 12 * ada),
        wallet_output_with(188 * ada, 1),
        pay(agent(), 9 * ada),
      ],
    },
  )
}

// Run under a credential that is not a registered spender of this wallet.
test fail_withdraw_wrong_credential() fail {
  run_as(Script(#"2323"), payment(merchant(), 12 * ada))
}

test fail_withdraw_key_credential() fail {
  run_as(VerificationKey(agent_key), payment(merchant(), 12 * ada))
}

// Any purpose other than publish/withdraw fails (no `_ -> True` fallback).
test fail_wrong_purpose() fail {
  let redeemer: Data = 0
  settings_bound_limit.settings_bound_limit.else(
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
    ScriptContext {
      transaction: payment(merchant(), 12 * ada),
      redeemer,
      info: Minting(rule_hash),
    },
  )
}

// ======================================================= traces

const all_violations: List<Violation> =
  [
    MissingSettings,
    SettingsNotAuthentic,
    SettingsUnreadable,
    InvalidPolicy(NotMandateSettings),
    DecoyWalletInput,
    UnboundedValidity,
    Expired,
    HiddenOutflow,
    NativeAssetMoved,
    UnapprovedOutflow,
    OverCap,
  ]

// Each rejection has its own trace, so the off-chain layer can tell them apart.
test messages_distinct() {
  let messages = list.map(all_violations, message)
  list.length(list.unique(messages)) == list.length(all_violations)
}

test message_over_cap() {
  message(OverCap) == @"mandate: payment exceeds the per-payment cap"
}
