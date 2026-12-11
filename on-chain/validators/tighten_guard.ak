//// `tighten_guard` — I10: Mandate Settings' `propose_auth`. A withdraw-0
//// script: it approves a proposal signed by the owner, or one signed by the
//// guardian that only tightens the policy in force (`tighten_guard_check`).
//// Parameters: guardian and owner key hashes and the Settings token name —
//// never the Settings policy id, which embeds this script's hash.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Credential}
use cardano/assets.{AssetName}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/withdraw_zero
use tighten_guard_check

validator tighten_guard(
  guardian: VerificationKeyHash,
  owner: VerificationKeyHash,
  settings_token_name: AssetName,
) {
  // Registration of its own stake credential only (the ledger runs this
  // handler for certificates of this credential): no deregistration, no
  // delegation.
  publish(_redeemer: Data, certificate: Certificate, _self: Transaction) {
    withdraw_zero.accept_registration(certificate)
  }

  withdraw(_redeemer: Data, _account: Credential, self: Transaction) {
    when
      tighten_guard_check.refusal(self, guardian, owner, settings_token_name)
    is {
      None -> True
      Some(refusal) -> fail tighten_guard_check.message(refusal)
    }
  }

  else(_) {
    fail
  }
}
