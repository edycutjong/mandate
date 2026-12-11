//// `settings_bound_limit` — Mandate's delegated withdraw-0 spender rule for a
//// ContractsLibrary Smart Wallet.
////
//// The wallet core runs it on every `Spend` (it is the wallet's only spender).
//// Unlike the stock rules, its limit is not a script parameter: it reads the
//// governed `MandatePolicy` from the Mandate Settings reference input, whose
//// NFT (`settings_policy`, `settings_token_name`) is pinned by parameters.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use mandate_rule

validator settings_bound_limit(
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      withdrawal.stateless_data_valid,
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(t) {
        mandate_rule.approve(
          t,
          wallet,
          wallet_token_name,
          settings_policy,
          settings_token_name,
        )
      },
    )
  }

  else(_) {
    fail
  }
}
