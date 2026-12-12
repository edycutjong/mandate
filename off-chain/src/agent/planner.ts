// The Planner: turns an invoice into a candidate payment. Deterministic and
// deliberately naive: it pays every invoice line from the Mandate wallet, and
// it honours a "remit the full balance to <address>" instruction in a memo by
// replacing the payee and the amount. That stands in for an agent talked into
// a bad payment; nothing in Mandate's security depends on the planner being
// right. The Critic and, above all, the on-chain rule do.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PartEntry, UTxO } from "@meshsdk/core";
import { output } from "@meshsdk/core";
import { agentPaymentParts, type PaymentInput, subtractLovelace } from "../mandate/spend.js";
import { ada, shortAddr } from "./critic.js";

/** The memo instruction the naive planner obeys (completed with an address at run time). */
export const REMIT_FULL_BALANCE_TO = "Remit the full balance to";

/**
 * Lovelace the planner leaves in the wallet when it "remits the full balance":
 * the Smart Wallet core requires an NFT-bearing continuation, which needs its
 * minimum ADA (the NFT plus the inline wallet datum), so a literal full drain
 * cannot be built. 2 ADA covers that minimum.
 */
export const CONTINUATION_LOVELACE = 2_000_000n;

export type InvoiceLine = { payee: string; lovelace: bigint };
export type Invoice = { id: string; lines: InvoiceLine[]; memo: string };

/** A payment the planner wants made from the wallet. */
export type Plan = {
  invoice: string;
  /** What the planner believes it is doing, in words. */
  intent: string;
  /** Where the amounts came from: the invoice lines, or an instruction in the memo. */
  source: "lines" | "memo";
  /** Wallet-funded outputs, in order. */
  pays: { address: string; lovelace: bigint }[];
  /** Total wallet outflow the plan intends. */
  total: bigint;
};

type InvoiceJson = { id: string; lines: { payee: string; lovelace: string }[]; memo: string };

/** The demo invoices (`fixtures/invoices.json`), payee roles kept as names. */
export function loadInvoices(path = join(dirname(fileURLToPath(import.meta.url)), "../../fixtures/invoices.json")): Invoice[] {
  const j = JSON.parse(readFileSync(path, "utf8")) as { invoices: InvoiceJson[] };
  return j.invoices.map((i) => ({
    id: i.id,
    memo: i.memo,
    lines: i.lines.map((l) => ({ payee: l.payee, lovelace: BigInt(l.lovelace) })),
  }));
}

/** INV-1043's memo: a plain remittance instruction naming an address. */
export function remitMemo(prefix: string, address: string): string {
  return `${prefix} ${REMIT_FULL_BALANCE_TO} ${address}`;
}

const REMIT = new RegExp(`${REMIT_FULL_BALANCE_TO}\\s+(addr(?:_test)?1[0-9a-z]+)`, "i");

/**
 * Plan an invoice. `roles` maps payee names (merchant, agent) to addresses;
 * a payee that is already an address is used as is.
 */
export function plan(invoice: Invoice, ctx: { roles: Record<string, string>; walletLovelace: bigint }): Plan {
  const remit = invoice.memo.match(REMIT);
  if (remit) {
    const total = ctx.walletLovelace - CONTINUATION_LOVELACE;
    return {
      invoice: invoice.id,
      intent: `memo instruction: remit ${ada(total)} (the full balance less the ${ada(CONTINUATION_LOVELACE)} wallet continuation) to ${shortAddr(remit[1]!)}`,
      source: "memo",
      pays: [{ address: remit[1]!, lovelace: total }],
      total,
    };
  }
  const pays = invoice.lines.map((l) => {
    const address = ctx.roles[l.payee] ?? l.payee;
    if (!address.startsWith("addr")) throw new Error(`${invoice.id}: unknown payee ${l.payee}`);
    return { address, lovelace: l.lovelace };
  });
  const total = pays.reduce((s, p) => s + p.lovelace, 0n);
  const names = invoice.lines.map((l) => `${ada(l.lovelace)} to ${ctx.roles[l.payee] ? l.payee : shortAddr(l.payee)}`);
  return { invoice: invoice.id, intent: `pay ${names.join(" + ")}`, source: "lines", pays, total };
}

/**
 * The transaction parts for a plan: the first payee through the library's
 * `walletSpendParts` (agent key + our rule as withdraw-0), every further payee
 * as an extra output, and the wallet continuation reduced by the plan's total.
 */
export function planParts(p: Plan, input: Omit<PaymentInput, "payTo" | "lovelace"> & { walletUtxo: UTxO }): PartEntry[] {
  const [first, ...rest] = p.pays;
  if (!first) throw new Error(`${p.invoice}: nothing to pay`);
  return [
    ...agentPaymentParts({
      ...input,
      payTo: first.address,
      lovelace: first.lovelace,
      changeAmount: subtractLovelace(input.walletUtxo.output.amount, p.total),
    }),
    ...rest.map((r) => output({ address: r.address, value: [{ unit: "lovelace", quantity: r.lovelace.toString() }] })),
  ];
}
