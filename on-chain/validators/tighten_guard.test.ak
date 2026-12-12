//// I10 tighten-only guardian (attack class A11: a guardian key proposes a
//// looser mandate). Each `reason_*` test asserts the exact refusal on a
//// propose-shaped transaction (the Settings input, its continuation with the
//// proposal, a fee input); each refusal has a `pass_*` twin that differs only
//// in the one field the refusal names. `fail_*` tests run the validator.

use aiken/collection/list
use aiken/interval
use cardano/address.{Script, from_script}
use cardano/certificate.{
  DelegateBlockProduction, DelegateCredential, RegisterCredential,
  UnregisterCredential,
}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, placeholder}
use contracts_library/settings/spend.{validate_propose}
use contracts_library/settings/typed.{validate_datum}
use contracts_library/settings/types.{SettingsDatum}
use mandate_fixtures.{
  ada, agent, agent_key, as_setting, attacker, default_policy, guardian_key,
  input, lookalike_policy, merchant, now, owner_key, pay, settings_input_with,
  settings_output_at, settings_policy, settings_ref_datum, settings_token,
  window, with_cap,
}
use mandate_settings.{MandatePolicy}
use tighten_guard
use tighten_guard_check.{
  Loosens, NoProposal, NoSettingsInput, NotSigned, PendingMalformed,
  ProposalMalformed, SettingsClosed, SettingsUnreadable, refusal,
}

const guard_hash = #"0000000000000000000000000000000000000000000000000000000a"

fn datum(current: MandatePolicy, next: Option<MandatePolicy>) -> SettingsDatum {
  SettingsDatum {
    current: as_setting(current),
    next: when next is {
      None -> None
      Some(p) -> Some(as_setting(p))
    },
    next_apply: when next is {
      None -> None
      Some(_) -> Some(now + window + 10_000)
    },
  }
}

fn as_data(d: SettingsDatum) -> Data {
  let raw: Data = d
  raw
}

fn continuation(of: Input, d: SettingsDatum) -> Output {
  Output { ..of.output, datum: InlineDatum(d) }
}

/// A propose-shaped transaction on the real Mandate Settings, signed by `signer`.
fn propose_tx(
  before: SettingsDatum,
  proposed: MandatePolicy,
  signer: ByteArray,
) -> Transaction {
  let own = settings_ref_datum(as_data(before))
  let after = SettingsDatum {
    ..before,
    next: Some(as_setting(proposed)),
    next_apply: Some(now + window + 10_000),
  }
  Transaction {
    ..placeholder,
    inputs: [own, input(#"cc", pay(agent(), 10 * ada))],
    outputs: [continuation(own, after), pay(agent(), 9 * ada)],
    fee: 1 * ada,
    validity_range: interval.between(now, now + window),
    extra_signatories: [signer],
  }
}

fn base() -> SettingsDatum {
  datum(default_policy(), None)
}

fn guardian_proposes(p: MandatePolicy) -> Option<tighten_guard_check.Refusal> {
  refusal(
    propose_tx(base(), p, guardian_key),
    guardian_key,
    owner_key,
    settings_token,
  )
}

// ------------------------------------------------ the guardian may tighten

test pass_guardian_tightens_cap() {
  guardian_proposes(with_cap(default_policy(), 10 * ada)) == None
}

test pass_guardian_keeps_cap_equal() {
  guardian_proposes(with_cap(default_policy(), 25 * ada)) == None
}

test pass_guardian_freezes() {
  guardian_proposes(MandatePolicy { ..default_policy(), expires_at: now }) == None
}

test pass_guardian_drops_recipient() {
  guardian_proposes(
    MandatePolicy { ..default_policy(), allowed_recipients: [merchant()] },
  ) == None
}

// ------------------------------------------------ ... and never loosen

test reason_guardian_raises_cap() {
  guardian_proposes(with_cap(default_policy(), 25 * ada + 1)) == Some(Loosens)
}

test reason_guardian_adds_recipient() {
  guardian_proposes(
    MandatePolicy {
      ..default_policy(),
      allowed_recipients: [merchant(), attacker()],
    },
  ) == Some(Loosens)
}

test reason_guardian_extends_expiry() {
  let p = default_policy()
  guardian_proposes(MandatePolicy { ..p, expires_at: p.expires_at + 1 }) == Some(
    Loosens,
  )
}

test reason_guardian_malformed_proposal() {
  guardian_proposes(with_cap(default_policy(), 0)) == Some(ProposalMalformed)
}

test reason_guardian_empty_allow_list() {
  guardian_proposes(
    MandatePolicy { ..default_policy(), allowed_recipients: [] },
  ) == Some(ProposalMalformed)
}

// Measured against the policy in force (I11), not `current` alone: a guardian
// key cannot overwrite its own pending freeze with a looser expiry.
test reason_guardian_cannot_undo_pending_freeze() {
  let frozen = MandatePolicy { ..default_policy(), expires_at: now }
  let before = datum(default_policy(), Some(frozen))
  refusal(
    propose_tx(before, with_cap(default_policy(), 24 * ada), guardian_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(Loosens)
}

test pass_guardian_overwrites_pending_with_tighter() {
  let pending = with_cap(default_policy(), 20 * ada)
  let before = datum(default_policy(), Some(pending))
  refusal(
    propose_tx(before, with_cap(default_policy(), 15 * ada), guardian_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == None
}

// A malformed pending value (only the owner can write one) stops every spend
// (I11 + I2); replacing it with any valid policy would loosen the mandate, so
// only the owner may.
test reason_guardian_cannot_replace_malformed_pending() {
  let before = datum(default_policy(), Some(with_cap(default_policy(), 0)))
  refusal(
    propose_tx(before, with_cap(default_policy(), 20 * ada), guardian_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(PendingMalformed)
}

test pass_owner_replaces_malformed_pending() {
  let before = datum(default_policy(), Some(with_cap(default_policy(), 0)))
  refusal(
    propose_tx(before, with_cap(default_policy(), 20 * ada), owner_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == None
}

test reason_guardian_malformed_current() {
  let before = datum(with_cap(default_policy(), 0), None)
  refusal(
    propose_tx(before, with_cap(default_policy(), 10 * ada), guardian_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(SettingsUnreadable)
}

// With no Settings input there is nothing to check, so the guardian path
// approves nothing: the guard's credential is never a bare guardian signature
// that another script naming it as an authorizer could rely on.
fn guardian_without_settings_input() -> Transaction {
  let tx = propose_tx(base(), default_policy(), guardian_key)
  expect [_, fee] = tx.inputs
  Transaction { ..tx, inputs: [fee], outputs: [pay(agent(), 9 * ada)] }
}

test reason_guardian_without_settings_input() {
  refusal(
    guardian_without_settings_input(),
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(NoSettingsInput)
}

test reason_guardian_cannot_close() {
  let tx = propose_tx(base(), default_policy(), guardian_key)
  refusal(
    Transaction { ..tx, outputs: [pay(agent(), 9 * ada)] },
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(SettingsClosed)
}

test reason_guardian_no_proposal() {
  let tx = propose_tx(base(), default_policy(), guardian_key)
  expect [own, _] = tx.inputs
  refusal(
    Transaction {
      ..tx,
      outputs: [continuation(own, base()), pay(agent(), 9 * ada)],
    },
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(NoProposal)
}

test reason_guardian_unreadable_settings() {
  let tx = propose_tx(base(), default_policy(), guardian_key)
  expect [own, fee] = tx.inputs
  let raw: Data = 42
  refusal(
    Transaction {
      ..tx,
      inputs: [
        Input {
          ..own,
          output: Output { ..own.output, datum: InlineDatum(raw) },
        },
        fee,
      ],
    },
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(SettingsUnreadable)
}

// A decoy self-consistent Settings (another policy, same token name) tightened
// in the same transaction cannot launder a loosening of the real one: every
// Settings input is checked.
fn with_decoy(tx: Transaction, decoy_next: MandatePolicy) -> Transaction {
  let decoy = settings_input_with(
    settings_output_at(
      from_script(lookalike_policy),
      lookalike_policy,
      as_data(base()),
    ),
  )
  let decoy_after = SettingsDatum {
    ..base(),
    next: Some(as_setting(decoy_next)),
    next_apply: Some(now + window + 10_000),
  }
  Transaction {
    ..tx,
    inputs: [decoy, ..tx.inputs],
    outputs: [continuation(decoy, decoy_after), ..tx.outputs],
  }
}

test reason_decoy_settings_cannot_launder() {
  let tx = propose_tx(
    base(),
    with_cap(default_policy(), 100 * ada),
    guardian_key,
  )
    |> with_decoy(with_cap(default_policy(), 1 * ada))
  refusal(tx, guardian_key, owner_key, settings_token) == Some(Loosens)
}

// Input order carries no weight: the decoy sorting AFTER the real Settings
// launders nothing either (each Settings input is checked, the first refusal
// stands).
fn with_decoy_last(tx: Transaction, decoy_next: MandatePolicy) -> Transaction {
  let decoy = settings_input_with(
    settings_output_at(
      from_script(lookalike_policy),
      lookalike_policy,
      as_data(base()),
    ),
  )
  let decoy_after = SettingsDatum {
    ..base(),
    next: Some(as_setting(decoy_next)),
    next_apply: Some(now + window + 10_000),
  }
  Transaction {
    ..tx,
    inputs: list.concat(tx.inputs, [decoy]),
    outputs: list.concat(tx.outputs, [continuation(decoy, decoy_after)]),
  }
}

test reason_decoy_settings_after_real_cannot_launder() {
  let tx = propose_tx(
    base(),
    with_cap(default_policy(), 100 * ada),
    guardian_key,
  )
    |> with_decoy_last(with_cap(default_policy(), 1 * ada))
  refusal(tx, guardian_key, owner_key, settings_token) == Some(Loosens)
}

test pass_decoy_twin_both_tightened() {
  let tx = propose_tx(
    base(),
    with_cap(default_policy(), 10 * ada),
    guardian_key,
  )
    |> with_decoy(with_cap(default_policy(), 1 * ada))
  refusal(tx, guardian_key, owner_key, settings_token) == None
}

// ------------------------------------------------ the owner, and nobody else

test pass_owner_raises_cap() {
  refusal(
    propose_tx(base(), with_cap(default_policy(), 100 * ada), owner_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == None
}

test reason_agent_cannot_propose() {
  refusal(
    propose_tx(base(), with_cap(default_policy(), 10 * ada), agent_key),
    guardian_key,
    owner_key,
    settings_token,
  ) == Some(NotSigned)
}

// ------------------------------------------------ the validator itself

fn withdraw(tx: Transaction) -> Bool {
  let redeemer: Data = 0
  tighten_guard.tighten_guard.withdraw(
    guardian_key,
    owner_key,
    settings_token,
    redeemer,
    Script(guard_hash),
    tx,
  )
}

test pass_validator_guardian_tightens() {
  withdraw(
    propose_tx(base(), with_cap(default_policy(), 10 * ada), guardian_key),
  )
}

test fail_validator_guardian_loosens() fail {
  withdraw(
    propose_tx(base(), with_cap(default_policy(), 50 * ada), guardian_key),
  )
}

test fail_validator_unsigned() fail {
  withdraw(propose_tx(base(), with_cap(default_policy(), 10 * ada), agent_key))
}

test fail_validator_guardian_without_settings_input() fail {
  withdraw(guardian_without_settings_input())
}

fn publish(certificate) -> Bool {
  let redeemer: Data = 0
  tighten_guard.tighten_guard.publish(
    guardian_key,
    owner_key,
    settings_token,
    redeemer,
    certificate,
    placeholder,
  )
}

test pass_publish_registers() {
  publish(RegisterCredential { credential: Script(guard_hash), deposit: Never })
}

test fail_publish_unregisters() fail {
  publish(
    UnregisterCredential { credential: Script(guard_hash), refund: Never },
  )
}

test fail_publish_delegates() fail {
  publish(
    DelegateCredential {
      credential: Script(guard_hash),
      delegate: DelegateBlockProduction { stake_pool: #"0101" },
    },
  )
}

// The guard never names the Settings policy: the real Settings fixture is the
// stock one at `Script(settings_policy)`.
test settings_fixture_is_self_consistent() {
  let own = settings_ref_datum(as_data(base()))
  own.output.address == from_script(settings_policy)
}

// ------------------------------------------------ as deployed: library + guard
//
// Mandate Settings runs the library's `validate_propose` with `propose_auth =
// Script(tighten_guard)` (authorised when the guard runs as a withdrawal) on
// the SAME transaction the guard checks. The library alone admits a guardian
// loosening (it checks shape and timing only); the guard is what refuses it.

fn deployed(proposed: MandatePolicy, signer: ByteArray, with_guard: Bool) {
  let before = base()
  let tx = propose_tx(before, proposed, signer)
  let tx = Transaction {
    ..tx,
    withdrawals: if with_guard {
      [Pair(Script(guard_hash), 0)]
    } else {
      []
    },
  }
  let library = validate_propose(
    Script(guard_hash),
    10_000,
    Some(before),
    0,
    settings_ref_datum(as_data(before)).output_reference,
    tx,
    validate_datum,
  )
  (library, refusal(tx, guardian_key, owner_key, settings_token))
}

test pass_deployed_guardian_tightens() {
  deployed(with_cap(default_policy(), 10 * ada), guardian_key, True) == (
    True,
    None,
  )
}

test reason_deployed_guardian_loosens_only_guard_refuses() {
  deployed(with_cap(default_policy(), 50 * ada), guardian_key, True) == (
    True,
    Some(Loosens),
  )
}

test pass_deployed_owner_loosens() {
  deployed(with_cap(default_policy(), 50 * ada), owner_key, True) == (
    True,
    None,
  )
}

test fail_deployed_proposal_without_the_guard() {
  let (library, _) = deployed(
    with_cap(default_policy(), 10 * ada),
    guardian_key,
    False,
  )
  !library
}
