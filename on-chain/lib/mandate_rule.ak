//// Pure checks of the `settings_bound_limit` rule, unit-tested on their own.
////
//// Invariants (numbered as in `spec/mandate.md`, each cited where enforced):
//// I1 authentic Settings, I2 fail closed on schema, I3 per-payment cap,
//// I4 recipient conservation, I5 no other value leaves, I6 wallet-input
//// hygiene, I7 expiry, I11 ratchet. I8 (stateless registration) is in the
//// validator; I9 (governed change) is the stock Settings validator's.

use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{AssetName, Assets, PolicyId, has_nft}
use cardano/transaction.{Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal_scripts/hidden_outflow_logic.{
  no_hidden_outflows,
}
use mandate_settings.{
  Found, Invalid, MandatePolicy, NotAuthentic, NotFound, PolicyDefect,
  Unreadable, Valid, effective_policy, find_settings,
}

/// Why the rule rejects a spend.
pub type Violation {
  /// I1: no reference input holds the Mandate Settings NFT.
  MissingSettings
  /// I1: the Settings NFT sits outside the Settings validator's address.
  SettingsNotAuthentic
  /// I1/I2: the authentic Settings UTxO has no inline `SettingsDatum`.
  SettingsUnreadable
  /// I2/I11: `current` or a pending `next` is not a well-formed policy.
  InvalidPolicy(PolicyDefect)
  /// I6: an input at the wallet credential lacks the wallet NFT (decoy).
  DecoyWalletInput
  /// I7: the validity range has no finite upper bound.
  UnboundedValidity
  /// I7: the validity range reaches past `expires_at`.
  Expired
  /// I5: value leaves through a proposal, donation or deposit certificate.
  HiddenOutflow
  /// I5: a non-ADA asset leaves (or enters) the wallet.
  NativeAssetMoved
  /// I4: wallet lovelace reaches a non-allow-listed address or the fee.
  UnapprovedOutflow
  /// I3: net wallet outflow exceeds the per-payment cap.
  OverCap
}

/// A wallet UTxO (one definition for I3, I4, I5 and I6): at the wallet's
/// payment credential AND carrying the wallet NFT, as in the library's
/// `sum_at_credential`.
pub fn is_wallet_utxo(
  output: Output,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Bool {
  expect Script(wallet_hash) = wallet
  output.address.payment_credential == wallet && has_nft(
    output.value,
    wallet_hash,
    wallet_token_name,
  )
}

fn wallet_in(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Assets {
  sum_at_credential(
    list.map(self.inputs, fn(input) { input.output }),
    wallet,
    wallet_token_name,
  )
}

/// I3: net lovelace leaving the wallet, Σ wallet inputs − Σ wallet outputs.
/// It sums over EVERY wallet UTxO of the transaction, never "the" input, so a
/// second wallet UTxO cannot be approved by the same withdraw-0 run (I6).
pub fn wallet_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Int {
  assets.lovelace_of(wallet_in(self, wallet, wallet_token_name)) - assets.lovelace_of(
    sum_at_credential(self.outputs, wallet, wallet_token_name),
  )
}

/// I6: every input at the wallet credential carries the wallet NFT.
pub fn wallet_inputs_hygienic(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Bool {
  list.all(
    self.inputs,
    fn(input) {
      input.output.address.payment_credential != wallet || is_wallet_utxo(
        input.output,
        wallet,
        wallet_token_name,
      )
    },
  )
}

/// I7: the latest POSIX time the validity range still permits is
/// `<= expires_at`. Inclusive upper bound `t`: `t <= expires_at`; exclusive:
/// `t - 1 <= expires_at`. Returns `None` when the upper bound is not finite.
pub fn within_expiry(self: Transaction, expires_at: Int) -> Option<Bool> {
  let upper = self.validity_range.upper_bound
  when upper.bound_type is {
    Finite(t) ->
      if upper.is_inclusive {
        Some(t <= expires_at)
      } else {
        Some(t - 1 <= expires_at)
      }
    _ -> None
  }
}

/// I5: the wallet's non-ADA assets are the same on both legs (ADA-only v1).
pub fn native_assets_kept(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Bool {
  assets.without_lovelace(wallet_in(self, wallet, wallet_token_name)) == assets.without_lovelace(
    sum_at_credential(self.outputs, wallet, wallet_token_name),
  )
}

/// I4: wallet funds reach only allow-listed full addresses.
///
///   Σ lovelace of outputs ∉ allowed ∪ wallet  +  fee
///     <=  Σ lovelace of inputs at KEY addresses
///
/// Ledger identity: W_in + K_in + S_in + Wd + R = W_out + A_out + N_out + fee
/// + H, where K_in = inputs at key addresses, S_in = every other non-wallet
/// input (scripts, NFT-less decoys). With H = 0 (I5, checked in the same
/// conjunction by `first_violation`) this gives
/// A_out >= (W_in − W_out) + S_in + Wd + R >= W_in − W_out: allow-listed
/// addresses receive at least what the wallet loses PLUS everything any script
/// input releases. Only key inputs count as the agent's funds: their owners
/// must sign, so a compromised agent can bring only its own. Counting a script
/// input instead (a second Smart Wallet at another script hash, any script
/// the agent can unlock) would let two rules share one payment to an
/// allow-listed address (double satisfaction): the payee is paid once, the
/// attacker keeps the other half (`reason_cross_wallet_double_satisfaction`).
/// Reference inputs (the Settings UTxO's ADA) and reward withdrawals are never
/// agent funds. An NFT-less output at the wallet credential is not a wallet
/// UTxO, so it counts as unapproved (stricter).
pub fn recipients_conserved(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  allowed: List<Address>,
) -> Bool {
  let unapproved = list.foldl(
    self.outputs,
    self.fee,
    fn(output, acc) {
      if is_wallet_utxo(output, wallet, wallet_token_name) || list.has(
        allowed,
        output.address,
      ) {
        acc
      } else {
        acc + assets.lovelace_of(output.value)
      }
    },
  )
  let key_in = list.foldl(
    self.inputs,
    0,
    fn(input, acc) {
      when input.output.address.payment_credential is {
        VerificationKey(_) -> acc + assets.lovelace_of(input.output.value)
        Script(_) -> acc
      }
    },
  )
  unapproved <= key_in
}

/// The checks that read the policy, in order: I6, I7, I5, I4, I3.
fn policy_violation(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  policy: MandatePolicy,
) -> Option<Violation> {
  if !wallet_inputs_hygienic(self, wallet, wallet_token_name) {
    Some(DecoyWalletInput)
  } else {
    when within_expiry(self, policy.expires_at) is {
      None -> Some(UnboundedValidity)
      Some(False) -> Some(Expired)
      Some(True) ->
        if !no_hidden_outflows(self) {
          Some(HiddenOutflow)
        } else if !native_assets_kept(self, wallet, wallet_token_name) {
          Some(NativeAssetMoved)
        } else if !recipients_conserved(
          self,
          wallet,
          wallet_token_name,
          policy.allowed_recipients,
        ) {
          Some(UnapprovedOutflow)
        } else if wallet_outflow(self, wallet, wallet_token_name) > policy.max_lovelace_per_payment {
          // I3 is inclusive on purpose: a payment of exactly the cap passes
          // (the stock `lovelace_delta_below_bound` is strict).
          Some(OverCap)
        } else {
          None
        }
    }
  }
}

/// The first invariant a spend violates, or `None` when the rule approves it.
pub fn first_violation(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Option<Violation> {
  // I1: authentic Settings, read from a reference input only.
  when find_settings(self, settings_policy, settings_token_name) is {
    NotFound -> Some(MissingSettings)
    NotAuthentic -> Some(SettingsNotAuthentic)
    Unreadable -> Some(SettingsUnreadable)
    Found(settings) ->
      // I2 + I11: the stricter of `current` and a pending `next`.
      when effective_policy(settings) is {
        Invalid(defect) -> Some(InvalidPolicy(defect))
        Valid(policy) ->
          policy_violation(self, wallet, wallet_token_name, policy)
      }
  }
}

/// The trace each rejection fails with (asserted end to end off-chain).
pub fn message(violation: Violation) -> String {
  when violation is {
    MissingSettings -> @"mandate: no Mandate Settings reference input"
    SettingsNotAuthentic ->
      @"mandate: Settings NFT outside the Settings address"
    SettingsUnreadable -> @"mandate: Settings datum unreadable"
    InvalidPolicy(_) -> @"mandate: Settings policy malformed or out of bounds"
    DecoyWalletInput -> @"mandate: wallet-address input without the wallet NFT"
    UnboundedValidity -> @"mandate: validity range has no upper bound"
    Expired -> @"mandate: mandate expired"
    HiddenOutflow -> @"mandate: value leaves outside the outputs"
    NativeAssetMoved -> @"mandate: native assets may not move"
    UnapprovedOutflow ->
      @"mandate: wallet funds reach a non-allow-listed address"
    OverCap -> @"mandate: payment exceeds the per-payment cap"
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
    Some(violation) -> fail message(violation)
  }
}
