//// Stacking Mandate's rule with the library's stock STATEFUL spender
//// `lovelace_spending_period_limit` on ONE wallet (the Smart Wallet runs every
//// entry of `spenders`, so both must approve the same transaction).
////
//// The two bound different things: `settings_bound_limit` caps EACH payment
//// with a governed, tighten-only cap and allow-list; the stock period limit
//// caps the CUMULATIVE outflow per fixed period (its state, `{period,
//// acc_spend}`, advances in the wallet datum). Each test below runs the full
//// `settings_bound_limit` validator AND the library's `validate_withdraw` on
//// the same ledger-balanced transaction.
////
//// Fixture: the default policy (25 ADA per payment, merchant + supplier),
//// period = one day, budget = 30 ADA per day.

use aiken/crypto.{ScriptHash}
use aiken/interval
use cardano/address.{Script, from_script}
use cardano/assets
use cardano/transaction.{InlineDatum, Output, Transaction}
use contracts_library/smart_wallet/types.{WalletDatum}
use contracts_library/smart_wallet/withdrawal_scripts/lovelace_spending_period_limit_logic.{
  SpendingPeriodState, validate_withdraw,
}
use mandate_fixtures.{
  ada, agent, agent_key, attacker, balanced, default_policy, input, merchant,
  now, pay, rule_hash, settings_policy, settings_ref, settings_token, supplier,
  wallet_hash, wallet_token, window,
}
use mandate_rule.{OverCap, UnapprovedOutflow, Violation, first_violation}
use settings_bound_limit

const period_hash: ScriptHash =
  #"5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e"

const day = 86_400_000

const budget = 30 * ada

/// The end of the one-day period containing `now` (as the library computes it).
fn period_of(time: Int) -> Int {
  ( time / day + 1 ) * day
}

fn state(period: Int, acc_spend: Int) -> Data {
  let s: Data = SpendingPeriodState { period, acc_spend }
  s
}

/// A wallet UTxO whose `spenders` holds BOTH scripts: Mandate's marker `0`
/// and the period limit's state.
fn stacked_wallet(lovelace: Int, period_state: Data) -> Output {
  let marker: Data = 0
  let spenders: Pairs<ScriptHash, Data> =
    [Pair(rule_hash, marker), Pair(period_hash, period_state)]
  Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, wallet_token, 1),
    datum: InlineDatum(WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

/// The canonical agent payment from a 200 ADA stacked wallet, at `time`, with
/// the period state moving from `before` to `after`.
fn stacked_payment(
  to: address.Address,
  amount: Int,
  time: Int,
  before: Data,
  after: Data,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      input(#"bb", stacked_wallet(200 * ada, before)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    reference_inputs: [settings_ref(default_policy())],
    outputs: [
      pay(to, amount),
      stacked_wallet(200 * ada - amount, after),
      pay(agent(), 9 * ada),
    ],
    fee: 1 * ada,
    withdrawals: [Pair(Script(rule_hash), 0), Pair(Script(period_hash), 0)],
    validity_range: interval.between(time, time + window),
    extra_signatories: [agent_key],
  }
}

/// Mandate's full validator, as the wallet core invokes it.
fn mandate_ok(tx: Transaction) -> Bool {
  let redeemer: Data = 0
  settings_bound_limit.settings_bound_limit.withdraw(
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
    redeemer,
    Script(rule_hash),
    tx,
  )
}

fn mandate_violation(tx: Transaction) -> Option<Violation> {
  first_violation(
    tx,
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
  )
}

/// The library's stock period limit on the same transaction.
fn period_ok(tx: Transaction) -> Bool {
  validate_withdraw(
    tx,
    Script(wallet_hash),
    wallet_token,
    period_hash,
    day,
    budget,
  )
}

// ------------------------------------------------- both approve, state moves

// First payment of the day: Mandate approves although another spender's Data
// changes on the same wallet (its I8 check reads only its own marker).
test stacked_pass_first_payment_of_the_period() {
  let tx =
    stacked_payment(
      merchant(),
      20 * ada,
      now,
      state(0, 0),
      state(period_of(now), 20 * ada),
    )
  balanced(tx, 0) && mandate_ok(tx) && period_ok(tx)
}

test stacked_pass_second_payment_within_the_budget() {
  let p = period_of(now)
  let tx =
    stacked_payment(
      supplier(),
      10 * ada,
      now,
      state(p, 20 * ada),
      state(p, 30 * ada),
    )
  balanced(tx, 0) && mandate_ok(tx) && period_ok(tx)
}

// ------------------------- many small payments: the period limit binds

// Each payment is under Mandate's 25 ADA cap, so the per-payment rule alone
// would approve it; the stock period limit refuses the cumulative 32 ADA.
test stacked_small_payment_over_the_daily_budget_refused() {
  let p = period_of(now)
  let tx =
    stacked_payment(
      merchant(),
      12 * ada,
      now,
      state(p, 20 * ada),
      state(p, 32 * ada),
    )
  balanced(tx, 0) && mandate_violation(tx) == None && !period_ok(tx)
}

// The agent cannot launder the budget by writing a lower `acc_spend` into the
// continuation: the period script recomputes it from the wallet's net outflow.
// Isolated: 10 + 12 = 22 ADA is within the 30 ADA budget, so only the written
// accumulator (0 instead of 22) is wrong; the honest twin passes.
fn accumulator_written(written: Int) -> Transaction {
  let p = period_of(now)
  stacked_payment(merchant(), 12 * ada, now, state(p, 10 * ada), state(p, written))
}

test stacked_understated_accumulator_refused() {
  let tx = accumulator_written(0)
  balanced(tx, 0) && mandate_violation(tx) == None && !period_ok(tx)
}

test stacked_pass_honest_accumulator() {
  let tx = accumulator_written(22 * ada)
  balanced(tx, 0) && mandate_ok(tx) && period_ok(tx)
}

// A new day rolls the period over: the budget is available again.
test stacked_pass_next_period_resets_the_budget() {
  let p = period_of(now)
  let tomorrow = now + day
  let tx =
    stacked_payment(
      merchant(),
      20 * ada,
      tomorrow,
      state(p, 30 * ada),
      state(period_of(tomorrow), 20 * ada),
    )
  p < period_of(tomorrow) && balanced(tx, 0) && mandate_ok(tx) && period_ok(tx)
}

// --------------- Mandate binds what the period limit cannot see

// Within the 30 ADA daily budget but over the governed 25 ADA per-payment cap.
test stacked_over_cap_within_budget_refused_by_mandate() {
  let tx =
    stacked_payment(
      merchant(),
      26 * ada,
      now,
      state(0, 0),
      state(period_of(now), 26 * ada),
    )
  // 26 ADA is within the 30 ADA daily budget: the period limit approves.
  balanced(tx, 0) && period_ok(tx) && mandate_violation(tx) == Some(OverCap)
}

test stacked_fail_over_cap_within_budget() fail {
  mandate_ok(
    stacked_payment(
      merchant(),
      26 * ada,
      now,
      state(0, 0),
      state(period_of(now), 26 * ada),
    ),
  )
}

// Within the budget and the cap, but to a payee the mandate does not list:
// the stock period limit has no notion of recipients.
test stacked_unlisted_recipient_refused_by_mandate() {
  let tx =
    stacked_payment(
      attacker(),
      10 * ada,
      now,
      state(0, 0),
      state(period_of(now), 10 * ada),
    )
  balanced(tx, 0) && period_ok(tx) && mandate_violation(tx) == Some(
    UnapprovedOutflow,
  )
}

test stacked_fail_unlisted_recipient() fail {
  mandate_ok(
    stacked_payment(
      attacker(),
      10 * ada,
      now,
      state(0, 0),
      state(period_of(now), 10 * ada),
    ),
  )
}
