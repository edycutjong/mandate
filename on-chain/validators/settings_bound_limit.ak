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
  // I8: registers only with the canonical stateless marker `0` as its own
  // `spenders` data; unregisters only when leaving the wallet (Close or
  // UpdatePermissions), so the wallet can never be bricked by this rule.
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

  // I8: the marker is unchanged on both wallet legs; then the Mandate rule
  // (I1-I7, I11 in `mandate_rule`) must approve the spend.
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

  // I8: any other purpose fails (no permissive fallback).
  else(_) {
    fail
  }
}
