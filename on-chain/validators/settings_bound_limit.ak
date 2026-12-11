//// `settings_bound_limit` — Mandate's delegated withdraw-0 spender rule for a
//// ContractsLibrary Smart Wallet.
////
//// Day-0 skeleton: proves the wallet core invokes a custom spender script on
//// every `Spend`. The governed-policy checks are added on top of this shape.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal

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
      fn(_t) { settings_policy != settings_token_name },
    )
  }

  else(_) {
    fail
  }
}
