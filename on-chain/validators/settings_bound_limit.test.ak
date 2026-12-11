use aiken/crypto.{ScriptHash}
use cardano/address.{Address, Script, VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use contracts_library/smart_wallet/types.{WalletDatum} as wallet_types
use mandate_rule.{
  MissingSettings, OverCap, SettingsNotAuthentic, first_violation,
}
use mandate_settings.{MandatePolicy, MandateSettings}
use settings_bound_limit

const wallet_hash = #"11111111111111111111111111111111111111111111111111111111"

const rule_hash = #"22222222222222222222222222222222222222222222222222222222"

const settings_policy =
  #"33333333333333333333333333333333333333333333333333333333"

const merchant_key = #"44444444444444444444444444444444444444444444444444444444"

const agent_key = #"55555555555555555555555555555555555555555555555555555555"

const wallet_token = "wallet"

const settings_token = "settings"

const ada = 1_000_000

fn merchant() -> Address {
  Address {
    payment_credential: VerificationKey(merchant_key),
    stake_credential: None,
  }
}

fn agent() -> Address {
  Address {
    payment_credential: VerificationKey(agent_key),
    stake_credential: None,
  }
}

fn policy(cap: Int) -> MandatePolicy {
  MandatePolicy {
    max_lovelace_per_payment: cap,
    allowed_recipients: [merchant()],
    expires_at: 1_900_000_000_000,
  }
}

fn settings_output(address: Address, cap: Int) -> Output {
  let value: Data = MandateSettings { policy: policy(cap) }
  Output {
    address,
    value: assets.from_lovelace(5 * ada)
      |> assets.add(settings_policy, settings_token, 1),
    datum: InlineDatum(
      SettingsDatum { current: value, next: None, next_apply: None },
    ),
    reference_script: None,
  }
}

fn settings_ref(cap: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"aa", output_index: 0 },
    output: settings_output(from_script(settings_policy), cap),
  }
}

fn wallet_output(lovelace: Int) -> Output {
  let marker: Data = 0
  let spenders: Pairs<ScriptHash, Data> = [Pair(rule_hash, marker)]
  Output {
    address: from_script(wallet_hash),
    value: assets.from_lovelace(lovelace)
      |> assets.add(wallet_hash, wallet_token, 1),
    datum: InlineDatum(WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

fn pay(to: Address, lovelace: Int) -> Output {
  Output {
    address: to,
    value: assets.from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// The agent pays `amount` from a 200 ADA wallet to `to`.
fn spend_tx(to: Address, amount: Int, refs: List<Input>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: OutputReference {
          transaction_id: #"bb",
          output_index: 0,
        },
        output: wallet_output(200 * ada),
      },
      Input {
        output_reference: OutputReference {
          transaction_id: #"cc",
          output_index: 0,
        },
        output: pay(agent(), 10 * ada),
      },
    ],
    reference_inputs: refs,
    outputs: [
      pay(to, amount),
      wallet_output(200 * ada - amount),
      pay(agent(), 9 * ada),
    ],
    fee: 1 * ada,
  }
}

fn run(tx: Transaction) -> Bool {
  let redeemer: Data = 0
  settings_bound_limit.settings_bound_limit.withdraw(
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
    redeemer,
    Script(rule_hash),
    tx,
  )
}

test pass_within_cap() {
  run(spend_tx(merchant(), 12 * ada, [settings_ref(25 * ada)]))
}

test pass_exact_cap() {
  run(spend_tx(merchant(), 25 * ada, [settings_ref(25 * ada)]))
}

test fail_over_cap() fail {
  run(spend_tx(merchant(), 40 * ada, [settings_ref(25 * ada)]))
}

test fail_after_tighten() fail {
  run(spend_tx(merchant(), 12 * ada, [settings_ref(10 * ada)]))
}

test fail_without_settings_reference() fail {
  run(spend_tx(merchant(), 12 * ada, []))
}

test fail_lookalike_settings_at_wrong_address() fail {
  let lookalike = Input {
    output_reference: OutputReference { transaction_id: #"dd", output_index: 0 },
    output: settings_output(agent(), 1_000 * ada),
  }
  run(spend_tx(merchant(), 40 * ada, [lookalike]))
}

fn violation(tx: Transaction) -> Option<mandate_rule.Violation> {
  first_violation(
    tx,
    Script(wallet_hash),
    wallet_token,
    settings_policy,
    settings_token,
  )
}

fn lookalike() -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"dd", output_index: 0 },
    output: settings_output(agent(), 1_000 * ada),
  }
}

// Each rejection, asserted with its reason.

test reason_over_cap() {
  violation(spend_tx(merchant(), 40 * ada, [settings_ref(25 * ada)])) == Some(
    OverCap,
  )
}

test reason_after_tighten() {
  violation(spend_tx(merchant(), 12 * ada, [settings_ref(10 * ada)])) == Some(
    OverCap,
  )
}

test reason_missing_settings() {
  violation(spend_tx(merchant(), 12 * ada, [])) == Some(MissingSettings)
}

test reason_settings_not_authentic() {
  violation(spend_tx(merchant(), 12 * ada, [lookalike()])) == Some(
    SettingsNotAuthentic,
  )
}

test reason_none_within_cap() {
  violation(spend_tx(merchant(), 25 * ada, [settings_ref(25 * ada)])) == None
}
