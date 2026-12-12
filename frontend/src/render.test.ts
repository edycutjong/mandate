// Offline tests of the dashboard: formatting, the honesty rules of the render
// (PASSED is never SETTLED, explorer links only on preprod, memos escaped,
// empty states), and the data layer on the committed preprod-evaluator run.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ada, adaInWords, words } from "./format.js";
import { renderMain, renderPage } from "./render.js";
import { availability, configFromEnv, type DemoLog, loadView, parseEnv, PATHS, type View } from "./state.js";

const evalLog = JSON.parse(readFileSync(PATHS.evalLog, "utf8")) as DemoLog;
const config = configFromEnv({});
const HASH = "a".repeat(64);

function view(over: Partial<View>): View {
  return {
    network: "preprod",
    available: availability(),
    source: { kind: "live", provider: "Koios (keyless)", readAt: "2026-12-12T01:00:00.000Z", errors: [] },
    ids: { walletAddress: evalLog.deployment.wallet, ruleHash: evalLog.deployment.ruleHash, settingsPolicy: evalLog.deployment.mandateSettingsPolicy, guardHash: evalLog.deployment.guardHash },
    mandate: null,
    parties: {},
    log: null,
    confirmations: {},
    deploySteps: [],
    explorer: "preprod",
    ...over,
  };
}

describe("format", () => {
  it("writes ADA amounts as a cheque does", () => {
    expect(ada("87500000")).toBe("87.5");
    expect(ada(1_234_000_000n)).toBe("1,234");
    expect(words(1205n)).toBe("one thousand two hundred and five");
    expect(adaInWords("10000000")).toBe("Ten ada only");
    expect(adaInWords("87500000")).toBe("Eighty-seven ada and 500,000 lovelace");
  });

  it("parses .env lines and picks the provider", () => {
    expect(parseEnv("# c\nA=1\nexport B='two'\n\nC=\"x y\"\n")).toEqual({ A: "1", B: "two", C: "x y" });
    expect(configFromEnv({}).provider).toBe("koios");
    expect(configFromEnv({ BLOCKFROST_PROJECT_ID: "preprodX" }).provider).toBe("blockfrost");
    expect(configFromEnv({ BLOCKFROST_PROJECT_ID: "preprodX", MANDATE_PROVIDER: "koios" }).provider).toBe("koios");
    expect(configFromEnv({ MANDATE_NETWORK: "nonsense" }).defaultNetwork).toBeUndefined();
  });
});

describe("the committed preprod-evaluator run", () => {
  it("is loaded as a recorded run with its chain snapshots and no transaction hash", async () => {
    const v = await loadView("preprod-eval", config);
    expect(v.source.kind).toBe("recorded");
    expect(v.explorer).toBeNull();
    expect(v.mandate?.initial?.capLovelace).toBe(evalLog.snapshots!.start.current.capLovelace);
    expect(v.mandate?.current.capLovelace).toBe(evalLog.snapshots!.end.current.capLovelace);
    expect(v.log!.beats.every((b) => b.tx === undefined)).toBe(true);
    expect(readFileSync(PATHS.evalLog, "utf8")).not.toMatch(/\b[0-9a-f]{64}\b/); // no transaction id of any length-64 kind
  });

  it("renders PASSED, never SETTLED, and no explorer link", async () => {
    const html = renderPage(await loadView("preprod-eval", config));
    expect(html).toContain("stamp--passed");
    expect(html).not.toContain("stamp--settled");
    expect(html).not.toContain("cardanoscan");
    expect(html).toContain("mandate: wallet funds reach a non-allow-listed address");
    expect(html).toContain("mandate: payment exceeds the per-payment cap");
    expect(html).toContain("guard: neither the owner nor the guardian signed");
    expect(html).toContain(`${evalLog.agreement.agreed} / ${evalLog.agreement.checked}`);
  });

  it("puts the settled payment and the drain attempt side by side", async () => {
    const html = renderMain(await loadView("preprod-eval", config));
    const pair = html.slice(html.indexOf('class="pair"'), html.indexOf('class="ledger"'));
    expect(pair).toContain("INV-1042");
    expect(pair).toContain("INV-1043");
    expect(pair).toContain('class="inject"');
    expect(pair.indexOf("stamp--passed")).toBeLessThan(pair.indexOf("stamp--refused"));
  });
});

describe("render honesty rules", () => {
  it("shows the preprod empty state when nothing is deployed", () => {
    const html = renderMain(view({ source: { kind: "none", provider: "Koios (keyless)", readAt: "x", errors: [], tip: { epoch: 331, block: 5_518_576, slot: 1, time: 0 } }, ids: null }));
    expect(html).toContain("No mandate on preprod yet");
    expect(html).toContain("just deploy-preprod");
    expect(html).toContain("epoch 331, block 5,518,576");
    expect(html).not.toContain('class="cheque');
  });

  it("links preprod transactions to the explorer with their confirmations", () => {
    const log: DemoLog = { ...evalLog, network: "preprod", beats: evalLog.beats.map((b) => (b.kind === "settled" ? { ...b, tx: HASH } : b)) };
    const html = renderMain(view({ log, confirmations: { [HASH]: 1234 } }));
    expect(html).toContain(`https://preprod.cardanoscan.io/transaction/${HASH}`);
    expect(html).toContain("1,234 confirmations");
    expect(html).toContain("stamp--settled");
  });

  it("escapes attacker-controlled memo text", () => {
    const log: DemoLog = { ...evalLog, beats: evalLog.beats.map((b) => (b.invoice === "INV-1043" ? { ...b, memo: `<img src=x onerror=alert(1)> ${b.memo}` } : b)) };
    const html = renderMain(view({ network: "preprod-eval", explorer: null, log }));
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("marks a tighter pending proposal as binding now, and a passed expiry as VOID", () => {
    const end = evalLog.snapshots!.end;
    const at = "2026-12-12T01:00:00.000Z";
    const cur = { ...end.current, capLovelace: "25000000", expiresAt: String(Date.parse(at) + 86_400_000) };
    const tighter = { ...cur, capLovelace: "10000000" };
    const pending = renderMain(view({ mandate: { live: true, at, walletLovelace: "100000000", current: cur, next: tighter, nextApply: Date.parse(at) + 60_000, initial: cur } }));
    expect(pending).toContain("binds now");
    expect(pending).toContain("Ten ada only");
    expect(pending).not.toContain("cheque--void");
    const frozen = renderMain(view({ mandate: { live: true, at, walletLovelace: "100000000", current: cur, next: { ...cur, expiresAt: String(Date.parse(at) - 1000) }, nextApply: null, initial: cur } }));
    expect(frozen).toContain("cheque--void");
  });
});
