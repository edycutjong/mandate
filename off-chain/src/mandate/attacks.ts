// Adversarial transactions a compromised agent key can build against a
// Mandate wallet. Each is a well-formed transaction the stock Smart Wallet
// validator alone would accept (the agent key satisfies the M-of-N floor); the
// `settings_bound_limit` rule is what refuses it. The e2e suite submits each
// one and asserts the reason. Attack classes as in spec/mandate.md.

import {
  guard,
  mConStr0,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  spend,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import { walletDatumToData, walletSpendRedeemer } from "@contracts-library/meshjs";
import { agentPaymentParts, type PaymentInput, subtractLovelace } from "./spend.js";
import type { MandateWallet } from "./wallet.js";

/**
 * A6 change-output bypass: pay an allow-listed merchant, but leave `skim`
 * lovelace less in the wallet's continuation than the payment accounts for.
 * The builder balances the skimmed lovelace into the agent's own change
 * output, so wallet funds reach a non-allow-listed address. (With payment +
 * skim under the cap, only recipient conservation, I4, can refuse it.)
 */
export function changeBypassParts(o: PaymentInput & { skim: bigint }): PartEntry[] {
  return agentPaymentParts({
    ...o,
    changeAmount: subtractLovelace(o.walletUtxo.output.amount, o.lovelace + o.skim),
  });
}

/** Parts publishing `script` as a reference script in an output at `address`. */
export function referenceScriptParts(address: string, script: PlutusScript): PartEntry[] {
  return [output({ address, value: [], scriptRef: script })];
}

/** The UTxO at `address` carrying `scriptHash` as its reference script. */
export function findReferenceScript(utxos: UTxO[], scriptHash: string): UTxO | undefined {
  return utxos.find((u) => u.output.scriptHash === scriptHash);
}

/**
 * A1 double satisfaction: spend TWO Mandate wallets in one transaction, each
 * losing `lovelace`, with ONE merchant output of `lovelace`. Each rule, if it
 * only looked for "a payment to an allow-listed merchant", would be satisfied
 * by the same output; the other `lovelace` goes to the agent's change.
 */
export function doubleSatisfactionParts(o: {
  /** Each wallet with its UTxO and the reference-script UTxOs of its validator and rule
   * (four scripts inline exceed the 16 KB transaction limit). */
  wallets: { wallet: MandateWallet; utxo: UTxO; walletRef: UTxO; ruleRef: UTxO }[];
  walletConfigUtxo: UTxO;
  mandateSettingsUtxo: UTxO;
  agentKeyHash: string;
  payTo: string;
  lovelace: bigint;
  validFrom: number;
  validUntil: number;
}): PartEntry[] {
  return [
    guard.pubKey({ keyHash: o.agentKeyHash }),
    o.wallets.map(({ ruleRef }) =>
      withdrawal.plutus({
        script: { reference: ruleRef, version: "V3" },
        redeemer: { data: mConStr0([]) },
        amount: 0n,
      }),
    ),
    validity({ from: o.validFrom, until: o.validUntil }),
    o.wallets.map(({ utxo, walletRef }) =>
      spend.plutus({ utxo, script: { reference: walletRef, version: "V3" }, redeemer: { data: walletSpendRedeemer() } }),
    ),
    referenceInput({ utxo: o.walletConfigUtxo }),
    referenceInput({ utxo: o.mandateSettingsUtxo }),
    output({ address: o.payTo, value: [{ unit: "lovelace", quantity: o.lovelace.toString() }] }),
    o.wallets.map(({ wallet, utxo }) =>
      output({
        address: wallet.address,
        value: subtractLovelace(utxo.output.amount, o.lovelace),
        datum: { type: "inline", data: walletDatumToData(wallet.datum) },
      }),
    ),
  ];
}

/**
 * A1 decoy input: a legitimate-looking payment that also spends an NFT-less
 * UTxO sitting at the wallet's own script address (anyone can send one there).
 * Its value is not wallet value in the library's accounting, so it could pay
 * for a non-allow-listed output if a rule credited it.
 */
export function decoyInputParts(o: PaymentInput & { decoy: UTxO }): PartEntry[] {
  return [
    agentPaymentParts(o),
    spend.plutus({ utxo: o.decoy, script: o.wallet.script, redeemer: { data: walletSpendRedeemer() } }),
  ];
}
