//// Mandate's governed spending policy, stored in a contracts-library Settings
//// UTxO (the `current` field of its `SettingsDatum`), and how the rule reads it.

use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets.{AssetName, PolicyId, has_nft_strict}
use cardano/transaction.{InlineDatum, Transaction}
use contracts_library/settings/types.{SettingsDatum}

/// The spending policy the guardian proposes and the owner applies.
pub type MandatePolicy {
  /// Largest net lovelace outflow one spend may take from the wallet.
  max_lovelace_per_payment: Int,
  /// Full addresses wallet funds may reach.
  allowed_recipients: List<Address>,
  /// POSIX ms after which the mandate spends nothing.
  expires_at: Int,
}

/// Single-field record: encodes as `Constr(0, [_])`, the only shape the
/// library's `settings_typed` validator admits as a setting value.
pub type MandateSettings {
  policy: MandatePolicy,
}

/// Where the Mandate Settings reference input stands in a transaction.
pub type SettingsLookup {
  /// No reference input holds the Mandate Settings NFT.
  NotFound
  /// A reference input holds the NFT but sits outside the Settings
  /// validator's own address (`Script(settings_policy)`).
  NotAuthentic
  /// The authentic Settings datum.
  Found(SettingsDatum)
}

/// Look up the Settings datum on the reference input holding the Mandate
/// Settings NFT. A datum that is not inline or not a `SettingsDatum` fails the
/// transaction (fail closed).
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
        expect InlineDatum(datum) = input.output.datum
        expect settings: SettingsDatum = datum
        Found(settings)
      } else {
        NotAuthentic
      }
  }
}

/// The policy in force: the Settings `current` value, parsed as `MandateSettings`.
pub fn current_policy(settings: SettingsDatum) -> MandatePolicy {
  expect MandateSettings { policy }: MandateSettings = settings.current
  policy
}
