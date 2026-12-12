//// I10 tighten-only guardian: the check behind the `tighten_guard` withdraw-0
//// script, which Mandate Settings uses as its `propose_auth` (a script
//// credential is authorised when it runs as a withdrawal in the same
//// transaction, contracts-library `authorization.is_authorized`).
////
//// The owner may propose anything (it is the party the mandate protects).
//// The guardian may only propose a policy that is no looser than the policy
//// in force: cap not higher, allow-list a subset, expiry not later.
////
//// No circular parameter: the Settings policy id is the hash of the Settings
//// script, which embeds `propose_auth = Script(this script)`, so this script
//// cannot name the Settings policy. Instead it checks EVERY spent input that
//// is self-consistent Settings (held at `Script(p)` and carrying the NFT
//// `(p, settings_token_name)`), each against its continuation. A decoy
//// Settings in the same transaction therefore cannot launder a loosening of
//// the real one: the real one is always among the inputs checked.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use contracts_library/settings/types.{SettingsDatum}
use mandate_settings.{Invalid, MandatePolicy, Valid, parse_policy, stricter}

/// Why the guard refuses a transaction.
pub type Refusal {
  /// Neither the owner nor the guardian signed.
  NotSigned
  /// Guardian path, but no Settings input is spent: nothing to check, so
  /// nothing is approved (the guard is never a bare guardian signature).
  NoSettingsInput
  /// A Settings input has no continuation (a Close burns the NFT).
  SettingsClosed
  /// A Settings input or its continuation has no readable `SettingsDatum`,
  /// or the input's `current` is not a valid policy.
  SettingsUnreadable
  /// The continuation carries no pending proposal.
  NoProposal
  /// A pending proposal on the input is malformed: every spend is stopped
  /// (I11 + I2), and only the owner may replace it.
  PendingMalformed
  /// The proposed policy fails I2 (fail closed: it could brick the mandate).
  ProposalMalformed
  /// The proposed policy is looser than the policy in force.
  Loosens
}

/// The trace each refusal fails with.
pub fn message(refusal: Refusal) -> String {
  when refusal is {
    NotSigned -> @"guard: neither the owner nor the guardian signed"
    NoSettingsInput -> @"guard: no Settings input to check"
    SettingsClosed -> @"guard: the guardian may not close Settings"
    SettingsUnreadable -> @"guard: Settings datum unreadable"
    NoProposal -> @"guard: no pending proposal"
    PendingMalformed ->
      @"guard: only the owner may replace a malformed pending proposal"
    ProposalMalformed -> @"guard: proposed policy malformed or out of bounds"
    Loosens -> @"guard: the guardian may only tighten the mandate"
  }
}

/// `next` is no looser than `base`: cap not higher, every recipient already
/// allowed, expiry not later.
pub fn no_looser(next: MandatePolicy, base: MandatePolicy) -> Bool {
  and {
    next.max_lovelace_per_payment <= base.max_lovelace_per_payment,
    list.all(
      next.allowed_recipients,
      fn(address) { list.has(base.allowed_recipients, address) },
    ),
    next.expires_at <= base.expires_at,
  }
}

/// What a guardian proposal is measured against.
type InForce {
  /// The policy in force (I11: the stricter of `current` and a valid pending
  /// `next`). Measuring against `current` alone would let a guardian key
  /// overwrite its own pending freeze with the old policy, i.e. undo it.
  InForce(MandatePolicy)
  /// `current` is not a valid policy.
  CurrentInvalid
  /// A pending `next` is not a valid policy, so every spend is stopped:
  /// replacing it with any valid policy would loosen the mandate.
  PendingInvalid
}

fn in_force(datum: SettingsDatum) -> InForce {
  when parse_policy(datum.current) is {
    Invalid(_) -> CurrentInvalid
    Valid(current) ->
      when datum.next is {
        None -> InForce(current)
        Some(pending) ->
          when parse_policy(pending) is {
            Valid(p) -> InForce(stricter(current, p))
            Invalid(_) -> PendingInvalid
          }
      }
  }
}

fn settings_datum_of(output: Output) -> Option<SettingsDatum> {
  when output.datum is {
    InlineDatum(raw) ->
      if raw is datum: SettingsDatum {
        Some(datum)
      } else {
        None
      }
    _ -> None
  }
}

/// The Settings NFT policy of a self-consistent Settings input, if it is one.
fn settings_policy_of(input: Input, token_name: AssetName) -> Option<PolicyId> {
  when input.output.address.payment_credential is {
    Script(p) ->
      if assets.quantity_of(input.output.value, p, token_name) > 0 {
        Some(p)
      } else {
        None
      }
    _ -> None
  }
}

/// The guardian path for one Settings input.
fn check_settings_input(
  input: Input,
  policy_id: PolicyId,
  token_name: AssetName,
  outputs: List<Output>,
) -> Option<Refusal> {
  let continuation = list.find(
    outputs,
    fn(o) { assets.quantity_of(o.value, policy_id, token_name) > 0 },
  )
  when continuation is {
    None -> Some(SettingsClosed)
    Some(out) ->
      when (settings_datum_of(input.output), settings_datum_of(out)) is {
        (Some(before), Some(after)) ->
          when in_force(before) is {
            CurrentInvalid -> Some(SettingsUnreadable)
            PendingInvalid -> Some(PendingMalformed)
            InForce(base) ->
              when after.next is {
                None -> Some(NoProposal)
                Some(next) ->
                  when parse_policy(next) is {
                    Invalid(_) -> Some(ProposalMalformed)
                    Valid(proposed) ->
                      if no_looser(proposed, base) {
                        None
                      } else {
                        Some(Loosens)
                      }
                  }
              }
          }
        _ -> Some(SettingsUnreadable)
      }
  }
}

/// I10: `None` = approve. The owner's signature approves anything; otherwise
/// the guardian must sign, at least one Settings input must be spent, and
/// every Settings input must be tightened.
pub fn refusal(
  self: Transaction,
  guardian: VerificationKeyHash,
  owner: VerificationKeyHash,
  token_name: AssetName,
) -> Option<Refusal> {
  if list.has(self.extra_signatories, owner) {
    None
  } else if !list.has(self.extra_signatories, guardian) {
    Some(NotSigned)
  } else {
    let settings_inputs = list.filter(
      self.inputs,
      fn(input) { settings_policy_of(input, token_name) != None },
    )
    if list.is_empty(settings_inputs) {
      Some(NoSettingsInput)
    } else {
      list.foldl(
        settings_inputs,
        None,
        fn(input, found) {
          when found is {
            Some(_) -> found
            None -> {
              expect Some(p) = settings_policy_of(input, token_name)
              check_settings_input(input, p, token_name, self.outputs)
            }
          }
        },
      )
    }
  }
}
