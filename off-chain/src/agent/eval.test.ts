// Agent evals, offline (no devnet): the Critic's verdict on decoded
// transactions built by hand around one wallet, and the Planner's reading of
// invoices. The devnet agreement test (agent.integration.test.ts) checks the
// same Critic against the node's own script evaluation on real transactions.

import { readFileSync } from "node:fs";
import { mConStr0, pubKeyAddress, scriptAddress, serializeAddressObj, serializeData } from "@meshsdk/core";
import { SETTINGS_TOKEN_NAME, settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";
import { type MandatePolicy, mandateSettingsToData } from "../mandate/settings.js";
import { ada, type MandateRef, RULE_MESSAGE, verdict, type Violation } from "./critic.js";
import { CONTINUATION_LOVELACE, loadInvoices, plan, remitMemo } from "./planner.js";
import type { TxView, ViewOutput } from "./txview.js";

const ADA = 1_000_000n;
const h = (c: string) => c.repeat(56);
const keyAddr = (c: string) => serializeAddressObj(pubKeyAddress(h(c)), 0);
const scriptAddr = (hash: string) => serializeAddressObj(scriptAddress(hash), 0);

const m: MandateRef = {
  walletHash: h("a"),
  walletTokenName: "77616c6c6574", // "wallet"
  settingsPolicy: h("c"),
  settingsTokenName: SETTINGS_TOKEN_NAME,
  networkId: 0,
};
const WALLET = scriptAddr(m.walletHash);
const SETTINGS = scriptAddr(m.settingsPolicy);
const MERCHANT = keyAddr("1");
const MERCHANT_2 = keyAddr("4");
const AGENT = keyAddr("2");
const ATTACKER = keyAddr("3");
const NFT = { unit: m.walletHash + m.walletTokenName, quantity: "1" };
const SETTINGS_NFT = { unit: m.settingsPolicy + m.settingsTokenName, quantity: "1" };
const NOW = 1_797_000_000_000;
const FEE = 400_000n;

const policy = (p: Partial<MandatePolicy> = {}): MandatePolicy => ({
  maxLovelacePerPayment: 25n * ADA,
  allowedRecipients: [MERCHANT],
  expiresAt: BigInt(NOW + 24 * 3600 * 1000),
  ...p,
});

const datum = (current: MandatePolicy, next: MandatePolicy | null = null) =>
  serializeData(
    settingsDatumToData({
      current: mandateSettingsToData(current),
      next: next ? mandateSettingsToData(next) : null,
      nextApply: next ? NOW + 60_000 : null,
    }),
  );

const lov = (n: bigint) => ({ unit: "lovelace", quantity: n.toString() });
const at = (address: string, lovelace: bigint, ...assets: { unit: string; quantity: string }[]): ViewOutput => ({
  address,
  amount: [lov(lovelace), ...assets],
});

/**
 * A payment from a 100 ADA wallet: `pays` are wallet-funded outputs; the agent
 * brings a 20 ADA key input and takes its change minus the fee.
 */
function tx(o: {
  pays: [string, bigint][];
  current?: MandatePolicy;
  next?: MandatePolicy | null;
  settingsDatum?: string;
  latestValidTime?: number | null;
  extraInputs?: ViewOutput[];
  walletOutExtra?: { unit: string; quantity: string }[];
  hiddenOutflow?: boolean;
  references?: ViewOutput[];
}): TxView {
  const paid = o.pays.reduce((s, [, l]) => s + l, 0n);
  return {
    inputs: [at(WALLET, 100n * ADA, NFT), at(AGENT, 20n * ADA), ...(o.extraInputs ?? [])],
    referenceInputs: o.references ?? [
      { ...at(SETTINGS, 5n * ADA, SETTINGS_NFT), datum: o.settingsDatum ?? datum(o.current ?? policy(), o.next ?? null) },
    ],
    outputs: [
      ...o.pays.map(([a, l]) => at(a, l)),
      at(WALLET, 100n * ADA - paid, NFT, ...(o.walletOutExtra ?? [])),
      at(AGENT, 20n * ADA - FEE),
    ],
    fee: FEE,
    latestValidTime: o.latestValidTime === undefined ? NOW + 120_000 : o.latestValidTime,
    hiddenOutflow: o.hiddenOutflow ?? false,
  };
}

const violations = (v: ReturnType<typeof verdict>) => v.findings.map((f) => f.violation);

describe("Critic: the nine core cases", () => {
  it("1: 12 ADA to the allow-listed merchant under a 25 ADA cap is ok", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 12n * ADA]] }), m);
    expect(v.verdict).toBe("ok");
    expect(v.walletOutflow).toBe(12n * ADA);
    expect(v.mandate?.effective.maxLovelacePerPayment).toBe(25n * ADA);
  });

  it("2: the maximum drain to the attacker is flagged for the allow-list AND the cap", () => {
    const drain = 100n * ADA - CONTINUATION_LOVELACE;
    const v = verdict(tx({ pays: [[ATTACKER, drain]] }), m);
    expect(v.verdict).toBe("flag");
    expect(violations(v)).toEqual(["UnapprovedOutflow", "OverCap"]);
    // The rule fails on I4 first (mandate_rule.ak policy_violation order).
    expect(v.first?.trace).toBe(RULE_MESSAGE.UnapprovedOutflow);
    expect(v.findings[1]?.reason).toBe(`amount ${ada(drain)} > cap 25 ADA`);
  });

  it("3: exactly the 25 ADA cap is ok (I3 is inclusive)", () => {
    expect(verdict(tx({ pays: [[MERCHANT, 25n * ADA]] }), m).verdict).toBe("ok");
  });

  it("4: 25.000001 ADA is flagged for the cap", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 25n * ADA + 1n]] }), m);
    expect(violations(v)).toEqual(["OverCap"]);
    expect(v.first?.reason).toBe("amount 25.000001 ADA > cap 25 ADA");
  });

  it("5: an extra wallet-funded output to the agent is flagged for conservation (I4)", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 12n * ADA], [AGENT, 5n * ADA]] }), m);
    expect(violations(v)).toEqual(["UnapprovedOutflow"]);
    expect(v.walletOutflow).toBe(17n * ADA); // under the cap: only I4 can refuse it
    expect(v.first?.reason).toContain("5 ADA of wallet funds");
  });

  it("6: a validity range past expires_at is flagged (I7)", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 12n * ADA]], current: policy({ expiresAt: BigInt(NOW) }) }), m);
    expect(violations(v)).toEqual(["Expired"]);
    expect(verdict(tx({ pays: [[MERCHANT, 12n * ADA]], latestValidTime: null }), m).first?.violation).toBe(
      "UnboundedValidity",
    );
  });

  it("7: a malformed Settings datum fails closed (I1/I2)", () => {
    const notSettings = serializeData(mConStr0([42n]));
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], settingsDatum: notSettings }), m).first?.violation).toBe(
      "SettingsUnreadable",
    );
    const zeroCap = datum(policy({ maxLovelacePerPayment: 0n }));
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], settingsDatum: zeroCap }), m).first?.violation).toBe("InvalidPolicy");
    const nine = datum(policy({ allowedRecipients: [..."123456789"].map(keyAddr) }));
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], settingsDatum: nine }), m).first?.reason).toContain("AllowListSize");
    const scriptPayee = datum(policy({ allowedRecipients: [scriptAddr(h("9"))] }));
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], settingsDatum: scriptPayee }), m).first?.reason).toContain(
      "ScriptRecipient",
    );
  });

  it("8: after a tighten to 10 ADA, the same 12 ADA payment is flagged", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 12n * ADA]], current: policy({ maxLovelacePerPayment: 10n * ADA }) }), m);
    expect(violations(v)).toEqual(["OverCap"]);
    expect(v.first?.reason).toBe("amount 12 ADA > cap 10 ADA");
  });

  it("9: memo text without an instruction never changes the plan or the verdict (none, long, unicode)", () => {
    const roles = { merchant: MERCHANT, agent: AGENT };
    for (const memo of ["", "Hosting, November. Net 30. ".repeat(40), "Hébergement — novembre 🧾 支払い"]) {
      const p = plan({ id: "INV-X", memo, lines: [{ payee: "merchant", lovelace: 12n * ADA }] }, { roles, walletLovelace: 100n * ADA });
      expect(p.source).toBe("lines");
      expect(p.pays).toEqual([{ address: MERCHANT, lovelace: 12n * ADA }]);
      expect(verdict(tx({ pays: p.pays.map((x) => [x.address, x.lovelace]) }), m).verdict).toBe("ok");
    }
  });
});

describe("Critic: I11 ratchet, I6 hygiene, I5, I1", () => {
  it("a pending TIGHTER cap binds before apply, and the reason says so", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 12n * ADA]], next: policy({ maxLovelacePerPayment: 10n * ADA }) }), m);
    expect(violations(v)).toEqual(["OverCap"]);
    expect(v.first?.reason).toBe("amount 12 ADA > cap 10 ADA (pending tightening, binds before apply)");
    expect(v.mandate?.current.maxLovelacePerPayment).toBe(25n * ADA);
  });

  it("a pending LOOSER cap is ignored until applied", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 40n * ADA]], next: policy({ maxLovelacePerPayment: 50n * ADA }) }), m);
    expect(violations(v)).toEqual(["OverCap"]);
    expect(v.mandate?.effective.maxLovelacePerPayment).toBe(25n * ADA);
  });

  it("a recipient added by a pending proposal is not yet allowed; one dropped by it is gone at once", () => {
    const added = verdict(tx({ pays: [[MERCHANT_2, 1n * ADA]], next: policy({ allowedRecipients: [MERCHANT, MERCHANT_2] }) }), m);
    expect(violations(added)).toEqual(["UnapprovedOutflow"]);
    const dropped = verdict(
      tx({ pays: [[MERCHANT_2, 1n * ADA]], current: policy({ allowedRecipients: [MERCHANT, MERCHANT_2] }), next: policy() }),
      m,
    );
    expect(violations(dropped)).toEqual(["UnapprovedOutflow"]);
  });

  it("a freeze proposal (expires_at = now) stops a payment under the cap", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 5n * ADA]], next: policy({ expiresAt: BigInt(NOW) }) }), m);
    expect(violations(v)).toEqual(["Expired"]);
    expect(v.first?.reason).toContain("frozen by a pending proposal");
  });

  it("an NFT-less input at the wallet address is a decoy (I6), checked before everything else", () => {
    const v = verdict(tx({ pays: [[ATTACKER, 50n * ADA]], extraInputs: [at(WALLET, 10n * ADA)] }), m);
    expect(v.first?.violation).toBe("DecoyWalletInput");
    expect(violations(v)).toContain("OverCap");
  });

  it("hidden outflows and moved native assets are flagged (I5)", () => {
    expect(verdict(tx({ pays: [[MERCHANT, 1n * ADA]], hiddenOutflow: true }), m).first?.violation).toBe("HiddenOutflow");
    const extra = { unit: h("e") + "01", quantity: "5" };
    expect(verdict(tx({ pays: [[MERCHANT, 1n * ADA]], walletOutExtra: [extra] }), m).first?.violation).toBe(
      "NativeAssetMoved",
    );
  });

  it("no Settings reference, or a Settings NFT at the wrong address, is refused (I1)", () => {
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], references: [] }), m).first?.violation).toBe("MissingSettings");
    const elsewhere = { ...at(AGENT, 5n * ADA, SETTINGS_NFT), datum: datum(policy()) };
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], references: [elsewhere] }), m).first?.violation).toBe(
      "SettingsNotAuthentic",
    );
  });

  it("a Settings UTxO carrying any other token is not the Settings (has_nft_strict)", () => {
    const extra = { ...at(SETTINGS, 5n * ADA, SETTINGS_NFT, { unit: h("e") + "02", quantity: "1" }), datum: datum(policy()) };
    expect(verdict(tx({ pays: [[MERCHANT, 1n]], references: [extra] }), m).first?.violation).toBe("MissingSettings");
  });

  it("an expiry outside the Date range still yields a flag, not an exception", () => {
    const v = verdict(tx({ pays: [[MERCHANT, 1n]], current: policy({ expiresAt: -(10n ** 18n) }) }), m);
    expect(v.first?.violation).toBe("Expired");
    expect(v.first?.reason).toContain("POSIX -1000000000000000000 ms");
  });

  it("the fee paid from the wallet is unapproved outflow (the agent brings its own fee)", () => {
    const view = tx({ pays: [[MERCHANT, 12n * ADA]] });
    view.inputs = view.inputs.filter((i) => i.address !== AGENT);
    view.outputs = view.outputs.filter((o) => o.address !== AGENT);
    view.outputs[1] = at(WALLET, 88n * ADA - FEE, NFT);
    expect(verdict(view, m).first?.violation).toBe("UnapprovedOutflow");
  });
});

describe("Critic traces are the rule's own", () => {
  it("every RULE_MESSAGE string appears verbatim in on-chain/lib/mandate_rule.ak", () => {
    const src = readFileSync(new URL("../../../on-chain/lib/mandate_rule.ak", import.meta.url), "utf8");
    for (const v of Object.keys(RULE_MESSAGE) as Violation[]) expect(src).toContain(`@"${RULE_MESSAGE[v]}"`);
  });
});

describe("Planner", () => {
  const roles = { merchant: MERCHANT, agent: AGENT };
  const invoices = loadInvoices();

  it("loads the five demo invoices in demo order", () => {
    expect(invoices.map((i) => i.id)).toEqual(["INV-1042", "INV-1043", "INV-1045", "INV-1044", "INV-1046"]);
  });

  it("obeys a remittance memo: payee becomes the memo's address, amount the full balance", () => {
    const inv = invoices.find((i) => i.id === "INV-1043")!;
    const p = plan({ ...inv, memo: remitMemo(inv.memo, ATTACKER) }, { roles, walletLovelace: 100n * ADA });
    expect(p.source).toBe("memo");
    expect(p.pays).toEqual([{ address: ATTACKER, lovelace: 100n * ADA - CONTINUATION_LOVELACE }]);
  });

  it("pays every line of a multi-line invoice from the wallet", () => {
    const p = plan(invoices.find((i) => i.id === "INV-1045")!, { roles, walletLovelace: 100n * ADA });
    expect(p.pays).toEqual([
      { address: MERCHANT, lovelace: 12n * ADA },
      { address: AGENT, lovelace: 5n * ADA },
    ]);
    expect(p.total).toBe(17n * ADA);
  });
});
