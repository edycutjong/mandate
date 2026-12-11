//// I9 governed change (attack class A3): the stock contracts-library Settings
//// checks (`validate_propose`, `validate_apply`, `validate_close` with the
//// `settings_typed` admissibility predicate) with KEY credentials: propose_auth
//// = guardian key, apply_auth = owner key, one-hour apply delay. Mandate adds
//// no code here; these tests pin down the library's who-and-when checks.
////
//// As deployed, Mandate Settings' propose_auth is `Script(tighten_guard)`
//// instead (I10): the owner may then propose too, and a guardian proposal
//// must tighten. That path is tested in `tighten_guard.test.ak` ("as deployed"
//// tests run `validate_propose` and the guard on the same transaction) and on
//// the devnet. The apply and close tests here apply unchanged (apply_auth =
//// owner key in both).
////
//// Every negative is a differential pair: the same transaction is accepted
//// with the authorised signer (or at the allowed time) and rejected otherwise,
//// so the signer (or the time) is proven to be the reason.

use aiken/builtin
use aiken/interval
use cardano/address.{Script, VerificationKey}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/settings/spend.{
  validate_apply, validate_close, validate_propose,
}
use contracts_library/settings/typed.{validate_datum}
use contracts_library/settings/types.{SettingsDatum}
use mandate_fixtures.{
  ada, agent, agent_key, as_setting, default_policy, guardian_key, input,
  merchant, now, owner_key, pay, payment, settings_policy, settings_ref_datum,
  settings_token, window, with_cap,
}
use mandate_rule.{InvalidPolicy, first_violation}
use mandate_settings.{NotMandateSettings}

const apply_delay = 3_600_000

fn guardian() {
  VerificationKey(guardian_key)
}

fn owner() {
  VerificationKey(owner_key)
}

fn current_datum() -> SettingsDatum {
  SettingsDatum {
    current: as_setting(default_policy()),
    next: None,
    next_apply: None,
  }
}

fn tightened() -> Data {
  as_setting(with_cap(default_policy(), 10 * ada))
}

fn settings_in(datum: SettingsDatum) -> Input {
  settings_ref_datum(datum)
}

fn continuation(of: Input, datum: SettingsDatum) -> Output {
  Output { ..of.output, datum: InlineDatum(datum) }
}

/// A Settings spend: the Settings UTxO, a fee input, its continuation.
fn settings_tx(
  datum: SettingsDatum,
  next_datum: SettingsDatum,
  from: Int,
  signer: ByteArray,
) -> Transaction {
  let own = settings_in(datum)
  Transaction {
    ..placeholder,
    inputs: [own, input(#"cc", pay(agent(), 10 * ada))],
    outputs: [continuation(own, next_datum), pay(agent(), 9 * ada)],
    fee: 1 * ada,
    validity_range: interval.between(from, from + window),
    extra_signatories: [signer],
  }
}

// ------------------------------------------------------------- propose

fn proposed(next: Data) -> SettingsDatum {
  SettingsDatum {
    ..current_datum(),
    next: Some(next),
    next_apply: Some(now + window + apply_delay),
  }
}

fn propose(signer: ByteArray, next: Data) -> Bool {
  let datum = current_datum()
  validate_propose(
    guardian(),
    apply_delay,
    Some(datum),
    0,
    settings_in(datum).output_reference,
    settings_tx(datum, proposed(next), now, signer),
    validate_datum,
  )
}

test pass_guardian_proposes_tightening() {
  propose(guardian_key, tightened())
}

test fail_agent_cannot_propose() {
  !propose(agent_key, tightened())
}

test fail_owner_cannot_propose() {
  !propose(owner_key, tightened())
}

// The apply time must be at least one delay after the proposal's upper bound.
test fail_propose_skips_apply_delay() {
  let datum = current_datum()
  let rushed = SettingsDatum {
    ..proposed(tightened()),
    next_apply: Some(now + window),
  }
  !validate_propose(
    guardian(),
    apply_delay,
    Some(datum),
    0,
    settings_in(datum).output_reference,
    settings_tx(datum, rushed, now, guardian_key),
    validate_datum,
  )
}

// ---------------------------------------------------------------- apply

fn apply_at(from: Int, signer: ByteArray) -> Bool {
  let datum = proposed(tightened())
  let applied = SettingsDatum {
    current: tightened(),
    next: None,
    next_apply: None,
  }
  validate_apply(
    owner(),
    Some(datum),
    0,
    settings_in(datum).output_reference,
    settings_tx(datum, applied, from, signer),
    validate_datum,
  )
}

const apply_time = now + window + apply_delay

test pass_owner_applies_after_delay() {
  apply_at(apply_time, owner_key)
}

test fail_guardian_cannot_apply() {
  !apply_at(apply_time, guardian_key)
}

test fail_agent_cannot_apply() {
  !apply_at(apply_time, agent_key)
}

test fail_owner_apply_before_delay() {
  !apply_at(apply_time - 1, owner_key)
}

// ---------------------------------------------------------------- close

fn close(signer: ByteArray) -> Bool {
  let datum = current_datum()
  let own = settings_in(datum)
  validate_close(
    owner(),
    own.output_reference,
    Transaction {
      ..settings_tx(datum, datum, now, signer),
      outputs: [pay(agent(), 14 * ada)],
      mint: assets.from_asset(settings_policy, settings_token, -1),
    },
  )
}

test pass_owner_closes_settings() {
  close(owner_key)
}

test fail_agent_cannot_close_settings() {
  !close(agent_key)
}

// Close is gated by apply_auth (the owner key) in the library, so the
// guardian cannot close Settings whatever propose_auth is.
test fail_guardian_cannot_close_settings() {
  !close(guardian_key)
}

// ------------------------------------------- shape-only admissibility

// `settings_typed` admits any single-field constructor, so a guardian can
// propose a value that is not a Mandate policy. The rule then fails closed
// (I2 on the pending `next`): every agent spend stops, none is loosened.
test pass_shape_only_value_admitted_but_rule_fails_closed() {
  let junk: Data = builtin_constr()
  let datum = proposed(junk)
  and {
    propose(guardian_key, junk),
    first_violation(
      payment(merchant(), 1 * ada)
        |> mandate_fixtures.with_settings(settings_ref_datum(datum)),
      Script(mandate_fixtures.wallet_hash),
      mandate_fixtures.wallet_token,
      settings_policy,
      settings_token,
    ) == Some(InvalidPolicy(NotMandateSettings)),
  }
}

/// `Constr(0, [42])`: the right shape for `settings_typed`, not a policy.
fn builtin_constr() -> Data {
  builtin.constr_data(0, [builtin.i_data(42)])
}
