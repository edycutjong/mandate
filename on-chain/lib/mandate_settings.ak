//// Mandate's governed spending policy, stored in a contracts-library Settings
//// UTxO (`current`, plus a pending `next` of its `SettingsDatum`), and how the
//// rule reads it: authentic (I1), well-formed or rejected (I2), and the
//// stricter of `current` and a pending `next` (I11).

use aiken/collection/list
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use contracts_library/settings/types.{SettingsDatum}

/// The spending policy the guardian proposes and the owner applies.
pub type MandatePolicy {
  /// Largest net lovelace outflow one spend may take from the wallet (I3).
  max_lovelace_per_payment: Int,
  /// Full addresses wallet funds may reach (I4). Key credentials only (I2).
  allowed_recipients: List<Address>,
  /// Last POSIX ms at which the mandate may still spend (I7).
  expires_at: Int,
}

/// Single-field record: encodes as `Constr(0, [_])`, the only shape the
/// library's `settings_typed` validator admits as a setting value.
pub type MandateSettings {
  policy: MandatePolicy,
}

/// I2: an allow-list longer than this is rejected, which bounds the rule's
/// per-output membership check (resource exhaustion would be a liveness loss).
pub const max_recipients = 8

/// Where the Mandate Settings reference input stands in a transaction.
pub type SettingsLookup {
  /// No reference input holds the Mandate Settings NFT.
  NotFound
  /// A reference input holds the NFT but sits outside the Settings
  /// validator's own address (`Script(settings_policy)`).
  NotAuthentic
  /// The authentic Settings UTxO's datum is not an inline `SettingsDatum`.
  Unreadable
  /// The authentic Settings datum.
  Found(SettingsDatum)
}

/// Why a Settings value is not a usable `MandatePolicy` (I2).
pub type PolicyDefect {
  /// The value does not decode as `MandateSettings`.
  NotMandateSettings
  /// `max_lovelace_per_payment <= 0`.
  NonPositiveCap
  /// `allowed_recipients` is empty or longer than `max_recipients`.
  AllowListSize
  /// An allowed recipient has a script payment credential.
  ScriptRecipient
}

/// I1: look up the Settings datum on the reference input holding the Mandate
/// Settings NFT (`has_nft_strict`: lovelace plus exactly one unit of that NFT,
/// no other native asset at all), which must sit at `Script(settings_policy)`. On
/// stock Settings the NFT cannot sit elsewhere (its mint pins the address), so
/// the address check is defence in depth. Only `reference_inputs` are
/// searched: the policy is read, never spent, by an agent payment.
pub fn find_settings(
  self: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> SettingsLookup {
  when
    list.find(
      self.reference_inputs,
      fn(input) {
        has_nft_strict(input.output.value, settings_policy, settings_token_name)
      },
    )
  is {
    None -> NotFound
    Some(input) ->
      if input.output.address.payment_credential == Script(settings_policy) {
        when input.output.datum is {
          InlineDatum(datum) ->
            if datum is settings: SettingsDatum {
              Found(settings)
            } else {
              Unreadable
            }
          _ -> Unreadable
        }
      } else {
        NotAuthentic
      }
  }
}

/// A Settings value decoded as a policy, or why it is not one.
pub type Parsed {
  Valid(MandatePolicy)
  Invalid(PolicyDefect)
}

/// I2: decode a Settings value as a `MandatePolicy` and check its bounds. Any
/// defect rejects the spend (fail closed: liveness loss is acceptable, theft
/// is not).
pub fn parse_policy(value: Data) -> Parsed {
  if value is MandateSettings { policy }: MandateSettings {
    let size = list.length(policy.allowed_recipients)
    if policy.max_lovelace_per_payment <= 0 {
      Invalid(NonPositiveCap)
    } else if size < 1 || size > max_recipients {
      Invalid(AllowListSize)
    } else if list.all(policy.allowed_recipients, is_key_address) {
      Valid(policy)
    } else {
      // No script recipients in v1: a payout to a script address under a
      // missing or wrong datum would be stranded forever.
      Invalid(ScriptRecipient)
    }
  } else {
    Invalid(NotMandateSettings)
  }
}

fn is_key_address(address: Address) -> Bool {
  when address.payment_credential is {
    VerificationKey(_) -> True
    Script(_) -> False
  }
}

/// I11: the stricter of two policies. Cap = min, allow-list = intersection
/// (in `a`'s order), expiry = min. Taking the stricter of two policies can
/// never loosen either, so it is safe whoever proposed `b`.
pub fn stricter(a: MandatePolicy, b: MandatePolicy) -> MandatePolicy {
  MandatePolicy {
    max_lovelace_per_payment: min(
      a.max_lovelace_per_payment,
      b.max_lovelace_per_payment,
    ),
    allowed_recipients: list.filter(
      a.allowed_recipients,
      fn(address) { list.has(b.allowed_recipients, address) },
    ),
    expires_at: min(a.expires_at, b.expires_at),
  }
}

fn min(a: Int, b: Int) -> Int {
  if a <= b {
    a
  } else {
    b
  }
}

/// I11 + I2: the policy in force. `current` must pass I2; a pending `next`
/// (the guardian's proposal, before or after its apply time) must pass I2 too
/// and then binds at once through `stricter`: a tightening takes effect the
/// moment it is proposed, a loosening only once the owner applies it.
pub fn effective_policy(settings: SettingsDatum) -> Parsed {
  when parse_policy(settings.current) is {
    Invalid(defect) -> Invalid(defect)
    Valid(current) ->
      when settings.next is {
        None -> Valid(current)
        Some(next) ->
          when parse_policy(next) is {
            Invalid(defect) -> Invalid(defect)
            Valid(pending) -> Valid(stricter(current, pending))
          }
      }
  }
}
