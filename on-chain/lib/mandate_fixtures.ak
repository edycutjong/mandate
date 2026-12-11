//// Test fixtures for the Mandate rule: hand-built `Transaction`s on top of the
//// stdlib `transaction.placeholder`. Used by tests only.
////
//// `payment(to, amount)` is the canonical agent payment: a 200 ADA wallet UTxO
//// pays `amount` to `to`, the agent funds the 1 ADA fee from its own 10 ADA
//// input and takes 9 ADA change. Every scenario is a record update of it, and
//// every reason test also asserts `balanced(tx, extra)`, so a negative test can
//// only pass because of the violation it names, never a malformed fixture.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use mandate_settings.{MandatePolicy, MandateSettings}

pub const wallet_hash: ScriptHash =
  #"11111111111111111111111111111111111111111111111111111111"

pub const rule_hash: ScriptHash =
  #"22222222222222222222222222222222222222222222222222222222"

pub const settings_policy: ScriptHash =
  #"33333333333333333333333333333333333333333333333333333333"

pub const merchant_key: VerificationKeyHash =
  #"44444444444444444444444444444444444444444444444444444444"

pub const agent_key: VerificationKeyHash =
  #"55555555555555555555555555555555555555555555555555555555"

pub const supplier_key: VerificationKeyHash =
  #"66666666666666666666666666666666666666666666666666666666"

pub const attacker_key: VerificationKeyHash =
  #"77777777777777777777777777777777777777777777777777777777"

pub const guardian_key: VerificationKeyHash =
  #"88888888888888888888888888888888888888888888888888888888"

pub const owner_key: VerificationKeyHash =
  #"99999999999999999999999999999999999999999999999999999999"

pub const lookalike_policy: ScriptHash =
  #"abababababababababababababababababababababababababababab"

pub const wallet_token = "wallet"

pub const settings_token = "settings"

pub const ada = 1_000_000

/// POSIX ms of the fixture's validity range start.
pub const now = 1_800_000_000_000

/// The fixture's validity range is `[now, now + window]`, both inclusive.
pub const window = 600_000

/// Default mandate expiry: well after the validity range.
pub const expiry = 1_900_000_000_000

pub fn key_address(key: VerificationKeyHash) -> Address {
  Address { payment_credential: VerificationKey(key), stake_credential: None }
}

pub fn merchant() -> Address {
  key_address(merchant_key)
}

pub fn supplier() -> Address {
  key_address(supplier_key)
}

pub fn agent() -> Address {
  key_address(agent_key)
}

pub fn attacker() -> Address {
  key_address(attacker_key)
}

/// The demo policy: 25 ADA per payment, two allow-listed payees.
pub fn default_policy() -> MandatePolicy {
  MandatePolicy {
    max_lovelace_per_payment: 25 * ada,
    allowed_recipients: [merchant(), supplier()],
    expires_at: expiry,
  }
}

pub fn with_cap(policy: MandatePolicy, cap: Int) -> MandatePolicy {
  MandatePolicy { ..policy, max_lovelace_per_payment: cap }
}

pub fn as_setting(policy: MandatePolicy) -> Data {
  let value: Data = MandateSettings { policy }
  value
}

pub fn settings_datum(current: Data, next: Option<Data>) -> Data {
  let datum: Data = SettingsDatum {
    current,
    next,
    next_apply: when next is {
      None -> None
      Some(_) -> Some(now + window + 3_600_000)
    },
  }
  datum
}

/// A Settings UTxO holding `(policy_id, settings_token)` at `address`.
pub fn settings_output_at(
  address: Address,
  policy_id: ScriptHash,
  datum: Data,
) -> Output {
  Output {
    address,
    value: assets.from_lovelace(5 * ada)
      |> assets.add(policy_id, settings_token, 1),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

pub fn settings_input_with(output: Output) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"aa", output_index: 0 },
    output,
  }
}

/// The authentic Mandate Settings UTxO carrying `datum`.
pub fn settings_ref_datum(datum: Data) -> Input {
  settings_input_with(
    settings_output_at(from_script(settings_policy), settings_policy, datum),
  )
}

/// Authentic Settings with `current = policy` and nothing pending.
pub fn settings_ref(policy: MandatePolicy) -> Input {
  settings_ref_datum(settings_datum(as_setting(policy), None))
}

/// Authentic Settings with a pending proposal `next`.
pub fn settings_ref_pending(
  current: MandatePolicy,
  next: MandatePolicy,
) -> Input {
  settings_ref_datum(
    settings_datum(as_setting(current), Some(as_setting(next))),
  )
}

/// A wallet UTxO with `extra` assets, keeping the rule's canonical marker `0`
/// in `spenders` (I8).
pub fn wallet_output_with(lovelace: Int, marker: Data) -> Output {
  let spenders: Pairs<ScriptHash, Data> = [Pair(rule_hash, marker)]
  Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, wallet_token, 1),
    datum: InlineDatum(WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

pub fn wallet_output(lovelace: Int) -> Output {
  wallet_output_with(lovelace, 0)
}

pub fn input(id: ByteArray, output: Output) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: id, output_index: 0 },
    output,
  }
}

pub fn pay(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The canonical agent payment (see module doc).
pub fn payment(to: Address, amount: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      input(#"bb", wallet_output(200 * ada)),
      input(#"cc", pay(agent(), 10 * ada)),
    ],
    reference_inputs: [settings_ref(default_policy())],
    outputs: [
      pay(to, amount),
      wallet_output(200 * ada - amount),
      pay(agent(), 9 * ada),
    ],
    fee: 1 * ada,
    withdrawals: [Pair(Script(rule_hash), 0)],
    validity_range: interval.between(now, now + window),
    extra_signatories: [agent_key],
  }
}

pub fn with_settings(tx: Transaction, settings: Input) -> Transaction {
  Transaction { ..tx, reference_inputs: [settings] }
}

/// The ledger's lovelace balance: inputs + withdrawals = outputs + fee +
/// donation + `extra` (deposits the script context does not carry).
pub fn balanced(tx: Transaction, extra: Int) -> Bool {
  let sum_outputs = fn(outputs: List<Output>) {
    list.foldl(
      outputs,
      0,
      fn(output, acc) { acc + assets.lovelace_of(output.value) },
    )
  }
  let withdrawn = list.foldl(
    tx.withdrawals,
    0,
    fn(Pair(_, amount), acc) { acc + amount },
  )
  let donation = when tx.treasury_donation is {
    Some(amount) -> amount
    None -> 0
  }
  sum_outputs(list.map(tx.inputs, fn(i) { i.output })) + withdrawn == sum_outputs(
    tx.outputs,
  ) + tx.fee + donation + extra
}

/// `key`'s payment credential with an `Inline` stake credential of `stake`.
pub fn key_address_staked(
  key: VerificationKeyHash,
  stake: VerificationKeyHash,
) -> Address {
  Address {
    payment_credential: VerificationKey(key),
    stake_credential: Some(Inline(VerificationKey(stake))),
  }
}
