//// Pure checks of the `settings_bound_limit` rule, unit-tested on their own.

use aiken/collection/list
use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use mandate_settings.{
  Found, NotAuthentic, NotFound, current_policy, find_settings,
}

/// Net lovelace leaving the wallet: Σ wallet inputs − Σ wallet outputs, where a
/// wallet UTxO sits at `wallet` AND carries the wallet NFT (library
/// `sum_at_credential`).
pub fn wallet_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Int {
  let input = sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.lovelace_of(input) - assets.lovelace_of(output)
}

/// Why the rule rejects a spend.
pub type Violation {
  MissingSettings
  SettingsNotAuthentic
  OverCap
}

/// The first invariant a spend violates, or `None` when the rule approves it.
/// A Settings value that does not parse as `MandateSettings` fails the
/// transaction outright (fail closed).
pub fn first_violation(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Option<Violation> {
  when find_settings(self, settings_policy, settings_token_name) is {
    NotFound -> Some(MissingSettings)
    NotAuthentic -> Some(SettingsNotAuthentic)
    Found(settings) -> {
      let policy = current_policy(settings)
      // Per-payment cap, inclusive.
      if wallet_outflow(self, wallet, wallet_token_name) <= policy.max_lovelace_per_payment {
        None
      } else {
        Some(OverCap)
      }
    }
  }
}

/// The rule: approve, or fail with the violated invariant as the trace.
pub fn approve(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  when
    first_violation(
      self,
      wallet,
      wallet_token_name,
      settings_policy,
      settings_token_name,
    )
  is {
    None -> True
    Some(MissingSettings) ->
      fail @"mandate: no Mandate Settings reference input"
    Some(SettingsNotAuthentic) ->
      fail @"mandate: Settings NFT outside the Settings address"
    Some(OverCap) -> fail @"mandate: payment exceeds the per-payment cap"
  }
}
