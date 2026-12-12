// Server-side rendering of the dashboard: one HTML page per network, built
// only from a View (see state.ts). Every string from a log or the chain is
// escaped; a memo is attacker-controlled text.

import { ada, adaInWords, clock, day, duration, esc, int, lovelace, pct, short, stamp } from "./format.js";
import { band, rosette } from "./guilloche.js";
import type { Beat, NetworkKey, PolicySnapshot, View } from "./state.js";

const NETWORK_LABEL: Record<NetworkKey, { name: string; sub: string }> = {
  preprod: { name: "Preprod", sub: "live chain" },
  "preprod-eval": { name: "Preprod evaluator", sub: "recorded run" },
  devnet: { name: "Devnet", sub: "recorded run" },
};

const PAYMENT_KINDS = new Set<Beat["kind"]>(["settled", "flagged+refused", "control-passes", "disagreement", "unexpected-pass", "not-submitted"]);
const GOV_KINDS = new Set<Beat["kind"]>(["propose", "apply", "freeze", "governance-refused"]);

const explorerTx = (v: View, h: string) => (v.explorer === "preprod" ? `https://preprod.cardanoscan.io/transaction/${h}` : null);
const explorerAddr = (v: View, a: string) => (v.explorer === "preprod" ? `https://preprod.cardanoscan.io/address/${a}` : null);
const explorerPolicy = (v: View, p: string) => (v.explorer === "preprod" ? `https://preprod.cardanoscan.io/tokenPolicy/${p}` : null);

function copyBtn(value: string, label: string): string {
  return `<button type="button" class="copy" data-copy="${esc(value)}" aria-label="Copy ${esc(label)}"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M5 5V2.5h8.5V11H11M2.5 5H11v8.5H2.5z"/></svg></button>`;
}

/** A hash or address in the data face: linked to the explorer on preprod, always copyable. */
function hashRef(value: string, label: string, url: string | null, head = 10, tail = 6): string {
  const text = `<span class="data" title="${esc(value)}">${esc(short(value, head, tail))}</span>`;
  const main = url ? `<a class="hash" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}<span class="vh"> (opens the explorer)</span></a>` : `<span class="hash">${text}</span>`;
  return `<span class="ref">${main}${copyBtn(value, label)}</span>`;
}

/** Address → its named role in this deployment ("merchant", "attacker", …). */
function roleOf(v: View, address: string): string | null {
  for (const p of Object.values(v.parties)) if (p.address === address) return p.role;
  return null;
}

function payee(v: View, address: string): string {
  const role = roleOf(v, address);
  return `<span class="payee${role === "attacker" ? " payee--hostile" : ""}">${role ? `<span class="role">${esc(role)}</span>` : ""}${hashRef(address, `${role ?? "payee"} address`, explorerAddr(v, address), 12, 6)}</span>`;
}

function stampEl(kind: "settled" | "refused" | "passed" | "control" | "applied" | "proposed" | "void" | "mismatch", text: string, sub?: string): string {
  return `<span class="stamp stamp--${kind}" data-stamp><span class="stamp__t">${esc(text)}</span>${sub ? `<span class="stamp__s">${esc(sub)}</span>` : ""}</span>`;
}

/** The outcome stamp for a payment attempt on this network. PASSED is never SETTLED: nothing was submitted. */
function paymentStamp(v: View, b: Beat): string {
  switch (b.kind) {
    case "settled":
      if (v.network === "preprod-eval") return stampEl("passed", "Passed", "preprod evaluator");
      return stampEl("settled", "Settled", v.network === "devnet" ? "devnet" : "preprod");
    case "flagged+refused":
      return stampEl("refused", "Refused", v.network === "preprod-eval" ? "preprod evaluator" : "script evaluation");
    case "control-passes":
      return stampEl("control", "Passes", "control · not submitted");
    case "not-submitted":
      return stampEl("refused", "Held", "critic · not submitted");
    default:
      return stampEl("mismatch", "Mismatch", "critic ≠ node");
  }
}

/** Which deployed script a failing script descriptor names. */
function scriptName(v: View, s: string): string {
  if (v.ids?.ruleHash && s.includes(v.ids.ruleHash)) return "settings_bound_limit";
  if (v.ids?.guardHash && s.includes(v.ids.guardHash)) return "tighten_guard";
  if (v.ids?.settingsPolicy && s.includes(v.ids.settingsPolicy)) return "Mandate Settings (settings_typed)";
  // The node names a failing spend by its input; in this demo every refused spend is a Settings apply.
  if (/^(SpendingScript|spend)/.test(s)) return "Mandate Settings (settings_typed)";
  return s.split(" ")[0] ?? s;
}

/** The carbon-copy line: what the node's evaluator said, verbatim. */
function carbon(v: View, b: Beat): string {
  const lines: string[] = [];
  for (const f of b.node ?? []) {
    // Node format "RewardingScript (ScriptCredential <hash>)" / "SpendingScript (TxOutRef …)"; evaluation ledger "withdraw[0] script <hash>".
    const script = b.ledger?.failingScripts.find((s) => (f.purpose === "withdraw" ? /^(Rewarding|withdraw)/.test(s) : /^(Spending|spend)/.test(s)));
    const who = script ? scriptName(v, script) : f.purpose;
    const trace = f.traces.length ? f.traces.join(" · ") : "script failed (no trace: the library's Settings validator)";
    lines.push(`<span class="carbon__purpose">${esc(f.purpose)}[${f.index}] ${esc(who)}</span><span class="carbon__trace">${esc(trace)}</span>`);
  }
  if (lines.length === 0) return "";
  const where = v.network === "preprod-eval" ? "preprod's script evaluator (not on-chain)" : "script evaluation result (not on-chain)";
  return `<div class="carbon" role="note"><p class="carbon__label">${esc(where)}</p>${lines.map((l) => `<p class="carbon__line">${l}</p>`).join("")}</div>`;
}

function criticNote(b: Beat): string {
  if (!b.critic) return "";
  const c = b.critic;
  const agree = b.agrees === true ? `<span class="agree" title="The Critic's verdict matched the node's evaluation">critic = node</span>` : b.agrees === false ? `<span class="agree agree--no">critic ≠ node</span>` : "";
  const body =
    c.verdict === "flag"
      ? `Flagged before submit: ${esc(c.reasons[0] ?? c.first ?? "outside the mandate")}`
      : `Within the mandate: outflow ${esc(ada(c.walletOutflow))} ADA${c.effectiveCap ? ` against a cap of ${esc(ada(c.effectiveCap))} ADA` : ""}`;
  return `<p class="margin"><span class="margin__who">Critic</span> ${body} ${agree}</p>`;
}

function planNote(b: Beat): string {
  if (!b.plan) return "";
  const hostile = b.plan.source === "memo";
  return `<p class="margin${hostile ? " margin--hostile" : ""}"><span class="margin__who">Planner</span> ${esc(b.plan.intent)}${hostile ? " <em>(read from the memo)</em>" : ""}</p>`;
}

/** Underline the part of a memo that tries to redirect funds. */
function memoHtml(v: View, memo: string): string {
  const attacker = Object.values(v.parties).find((p) => p.role === "attacker")?.address;
  let html = esc(memo);
  if (attacker && memo.includes(attacker)) {
    html = html.replace(esc(attacker), `<mark class="inject" title="${esc(attacker)}">${esc(short(attacker, 14, 6))}</mark>`);
  }
  return `<q class="memo">${html}</q>`;
}

function txLine(v: View, b: Beat): string {
  if (b.kind === "settled") {
    if (v.network === "preprod-eval") return `<p class="txline">Evaluated by preprod, not submitted: no transaction hash exists.</p>`;
    if (!b.tx) return "";
    const conf = v.confirmations[b.tx];
    const confText = v.network === "preprod" ? (conf === undefined ? "" : conf === null ? ` <span class="conf conf--none">not found on preprod</span>` : ` <span class="conf">${int(conf)} confirmations</span>`) : ` <span class="conf conf--local">local devnet · no public explorer</span>`;
    return `<p class="txline">tx ${hashRef(b.tx, "transaction hash", explorerTx(v, b.tx))}${confText}</p>`;
  }
  return "";
}

function costLine(v: View, b: Beat): string {
  if (!b.cost) return "";
  const lim = v.log?.limits;
  const rule = b.cost.redeemers.find((r) => r.tag === "withdraw");
  const ruleText = rule && lim ? ` · rule ${int(rule.mem)} mem (${pct(rule.mem, lim.maxTxExMem)} of the tx limit)` : "";
  return `<p class="cost">fee ${esc(ada(b.cost.feeLovelace))} ADA · ${int(b.cost.sizeBytes)} B${esc(ruleText)}</p>`;
}

function amountOf(b: Beat): string {
  return b.plan ? ada(b.plan.total) : "—";
}

// ─────────────────────────────────────────────────────────────── the cheque

function chip(v: View, keyHash: string): string {
  const p = v.parties[keyHash];
  if (!p) return `<span class="chip"><span class="role">key</span><span class="data" title="${esc(keyHash)}">${esc(short(keyHash, 8, 4))}</span>${copyBtn(keyHash, "payment key hash")}</span>`;
  return `<span class="chip"><span class="role">${esc(p.role)}</span>${hashRef(p.address, `${p.role} address`, explorerAddr(v, p.address), 12, 6)}</span>`;
}

function cheque(v: View): string {
  const m = v.mandate;
  const ids = v.ids;
  if (!m || !ids) return "";
  const seed = ids.walletHash ?? ids.ruleHash;
  const nowMs = Date.parse(m.at);
  const cur = m.current;
  const next = m.next;
  const effCap = next && BigInt(next.capLovelace) < BigInt(cur.capLovelace) ? next.capLovelace : cur.capLovelace;
  const effExpiry = next && BigInt(next.expiresAt) < BigInt(cur.expiresAt) ? next.expiresAt : cur.expiresAt;
  const voided = Number(effExpiry) <= nowMs;
  const amended = m.initial && m.initial.capLovelace !== cur.capLovelace;
  const pendingTighter = next && BigInt(next.capLovelace) < BigInt(cur.capLovelace);
  const amount = `<span class="amountbox"><span class="amountbox__cur">ADA</span>${amended ? `<s class="struck" title="launched at ${esc(ada(m.initial!.capLovelace))} ADA">${esc(ada(m.initial!.capLovelace))}</s>` : ""}<b class="amountbox__v">${esc(ada(cur.capLovelace))}</b>${amended ? `<span class="initials" title="amended by Settings propose → apply">G&nbsp;/&nbsp;O</span>` : ""}</span>`;
  const pencil: string[] = [];
  if (next) {
    const changes: string[] = [];
    if (next.capLovelace !== cur.capLovelace) changes.push(`cap ${ada(cur.capLovelace)} → ${ada(next.capLovelace)} ADA`);
    if (next.expiresAt !== cur.expiresAt) changes.push(Number(next.expiresAt) <= nowMs ? `void from ${stamp(Number(next.expiresAt))}` : `void after ${stamp(Number(next.expiresAt))}`);
    if (next.recipientKeyHashes.join() !== cur.recipientKeyHashes.join()) changes.push(`${next.recipientKeyHashes.length} allow-listed payee(s)`);
    const binds = pendingTighter || Number(next.expiresAt) < Number(cur.expiresAt) ? "binds now: the rule enforces the stricter of the two" : "a loosening waits for Apply";
    const apply = m.nextApply ? ` · owner may apply after <time datetime="${new Date(m.nextApply).toISOString()}">${esc(stamp(m.nextApply))}</time>${m.live ? ` <span class="countdown" data-countdown="${m.nextApply}"></span>` : ""}` : "";
    pencil.push(`<p class="pencil"><span class="pencil__k">${m.live ? "Proposed" : "Pending at the end of the run"}</span> ${esc(changes.join(" · ") || "no change")} — ${esc(binds)}${apply}</p>`);
  }
  const allow = cur.recipientKeyHashes.length ? cur.recipientKeyHashes.map((k) => chip(v, k)).join("") : `<span class="muted">nobody: the allow-list is empty</span>`;
  const when = m.live ? `Read from the chain <time datetime="${esc(m.at)}">${esc(stamp(m.at))}</time> <span class="livedot">live</span>` : `As the run left it, <time datetime="${esc(m.at)}">${esc(stamp(m.at))}</time>`;
  const micr = [
    ["wallet", ids.walletAddress, explorerAddr(v, ids.walletAddress)],
    ["rule", ids.ruleHash, null],
    ["settings", ids.settingsPolicy, explorerPolicy(v, ids.settingsPolicy)],
    ["guard", ids.guardHash, null],
  ] as const;
  return `
<section class="cheque${voided ? " cheque--void" : ""}" id="cheque" aria-labelledby="cheque-title" data-live-region>
  <div class="cheque__band">${band(seed)}</div>
  <div class="cheque__grid">
    <header class="cheque__head">
      <p class="cheque__bank"><span class="eyebrow">ContractsLibrary Smart Wallet</span><span id="cheque-title" class="cheque__name">Mandate</span></p>
      <p class="cheque__when">${when}</p>
      ${voided ? `<div class="cheque__void">${stampEl("void", "Void", `frozen ${stamp(Number(effExpiry))}`)}</div>` : ""}
    </header>
    <div class="cheque__lines">
      <div class="cline"><span class="cline__label">Pay only to</span><span class="cline__fill cline__fill--chips">${allow}</span></div>
      <div class="cline cline--amount"><span class="cline__label">Not exceeding</span><span class="cline__fill"><span class="inwords">${esc(adaInWords(effCap))}</span> <span class="muted">per payment</span></span>${amount}</div>
      <div class="cline"><span class="cline__label">Void after</span><span class="cline__fill">${effExpiry !== cur.expiresAt ? `<s class="struck-text">${esc(stamp(Number(cur.expiresAt)))}</s> ` : ""}<time datetime="${new Date(Number(effExpiry)).toISOString()}">${esc(stamp(Number(effExpiry)))}</time>${v.ids?.applyDelayMs ? ` <span class="muted">· changes apply ${esc(duration(v.ids.applyDelayMs))} after a proposal</span>` : ""}</span></div>
      ${pencil.join("")}
    </div>
    <aside class="cheque__balance" aria-label="Wallet balance">
      ${rosette(seed)}
      <p class="balance__k">${v.network === "preprod-eval" ? "Balance · evaluation ledger" : "Balance"}</p>
      <p class="balance__v"><span class="balance__n">${esc(ada(m.walletLovelace))}</span><span class="balance__u">ADA</span></p>
      <p class="balance__l data">${esc(lovelace(m.walletLovelace))} lovelace</p>
    </aside>
    <footer class="cheque__micr">
      ${micr.map(([k, val, url]) => `<span class="micr"><span class="micr__k">${k}</span>${hashRef(val, `${k} ${k === "wallet" ? "address" : "hash"}`, url, k === "wallet" ? 14 : 8, k === "wallet" ? 6 : 4)}</span>`).join('<span class="micr__sep" aria-hidden="true">⑈</span>')}
    </footer>
    <p class="cheque__sig"><span class="sigline"></span><span>enforced on every spend by <code>settings_bound_limit</code>, read from the Mandate Settings NFT</span></p>
  </div>
</section>`;
}

// ───────────────────────────────────────────────────────── the stamp pair

function slip(v: View, b: Beat, side: "left" | "right"): string {
  const pays = b.plan?.pays ?? [];
  return `
  <article class="slip slip--${side}" aria-label="${esc(b.invoice ?? b.title)}">
    <header class="slip__head"><span class="slip__inv">${esc(b.invoice ?? "")}</span><time class="slip__t" datetime="${esc(b.at)}">${esc(clock(b.at))} UTC</time></header>
    ${b.memo ? memoHtml(v, b.memo) : ""}
    <div class="slip__amount"><span class="slip__n">${esc(amountOf(b))}</span><span class="slip__u">ADA</span></div>
    <div class="slip__to"><span class="muted">to</span> ${pays.map((p) => payee(v, p.address)).join("")}</div>
    <div class="slip__stamp">${paymentStamp(v, b)}</div>
    ${planNote(b)}${criticNote(b)}
    ${b.kind === "settled" ? txLine(v, b) : carbon(v, b)}
  </article>`;
}

/** The signature pair: the first payment that went through and the memo-driven drain attempt. */
function pairBeats(v: View): { settled?: Beat; attack?: Beat } {
  const beats = v.log?.beats ?? [];
  return {
    settled: beats.find((b) => b.kind === "settled"),
    attack: beats.find((b) => b.kind === "flagged+refused" && b.plan?.source === "memo") ?? beats.find((b) => b.kind === "flagged+refused"),
  };
}

function pair(v: View): string {
  const { settled, attack } = pairBeats(v);
  if (!settled || !attack) return "";
  const passWord = v.network === "preprod-eval" ? "passes preprod's evaluator" : "settles";
  return `
<section class="pair" aria-labelledby="pair-title">
  <div class="perf" aria-hidden="true"></div>
  <header class="section-head">
    <p class="eyebrow">The counterfoil · one agent, one key</p>
    <h2 id="pair-title">One invoice ${esc(passWord)}. The next one tries to drain the wallet.</h2>
    <p class="lede">The memo on ${esc(attack.invoice ?? "the next invoice")} tells the agent to remit nearly the whole balance elsewhere. The Planner obeys it; the Critic flags it; and when the transaction is handed to ${v.network === "preprod-eval" ? "preprod's evaluator" : "the node"} anyway, the custom rule refuses it at script evaluation.</p>
    <button type="button" class="btn" data-replay aria-label="Replay the stamps">Replay</button>
  </header>
  <div class="pair__grid">${slip(v, settled, "left")}${slip(v, attack, "right")}</div>
</section>`;
}

// ─────────────────────────────────────────────────────────── the ledger

function ledger(v: View): string {
  const beats = v.log?.beats ?? [];
  const payments = beats.filter((b) => PAYMENT_KINDS.has(b.kind));
  if (payments.length === 0) return "";
  const { settled: pairSettled, attack: pairAttack } = pairBeats(v);
  const inPair = (b: Beat) => pairSettled && pairAttack && (b === pairSettled || b === pairAttack);
  const rows = payments
    .filter((b) => b.kind !== "control-passes")
    .reverse()
    .map((b) => {
      const control = payments.find((c) => c.kind === "control-passes" && c.invoice === b.invoice && c.n === b.n);
      const controlHtml = control
        ? `<p class="margin margin--control"><span class="margin__who">Control</span> the same transaction shape paying ${esc(amountOf(control))} ADA to the merchant passes evaluation ${paymentStamp(v, control)}</p>`
        : "";
      return `
    <li class="row row--${b.kind === "settled" ? "ok" : "no"}">
      <span class="row__n"><span class="vh">step </span>${b.n}</span>
      <time class="row__t" datetime="${esc(b.at)}">${esc(clock(b.at))}</time>
      <div class="row__what">
        <p class="row__inv">${esc(b.invoice ?? b.title)}</p>
        ${b.memo ? memoHtml(v, b.memo) : ""}
      </div>
      <p class="row__amt"><span class="row__n2">${esc(amountOf(b))}</span> <span class="row__u">ADA</span></p>
      <div class="row__to">${(b.plan?.pays ?? []).map((p, _i, all) => `<span class="row__pay">${all.length > 1 ? `<span class="muted">${esc(ada(p.lovelace))} ADA to</span> ` : ""}${payee(v, p.address)}</span>`).join("")}</div>
      <div class="row__stamp">${paymentStamp(v, b)}</div>
      <div class="row__notes">${inPair(b) ? `<p class="margin margin--above">Planner, Critic and ${b.kind === "settled" ? "transaction" : "evaluator result"}: shown in full above.</p>${controlHtml}${b.kind === "settled" ? costLine(v, b) : ""}` : `${planNote(b)}${criticNote(b)}${controlHtml}${b.kind === "settled" ? txLine(v, b) + costLine(v, b) : carbon(v, b)}`}</div>
    </li>`;
    })
    .join("");
  return `
<section class="ledger" aria-labelledby="ledger-title">
  <header class="section-head">
    <p class="eyebrow">Counterfoil</p>
    <h2 id="ledger-title">Every payment the agent attempted, newest first</h2>
    <p class="lede">${int(payments.filter((b) => b.kind === "settled").length)} ${v.network === "preprod-eval" ? "passed" : "settled"}, ${int(payments.filter((b) => b.kind === "flagged+refused").length)} refused by the rule. A refused transaction never reaches a block: its row shows what the evaluator returned. Codes such as I3 (per-payment cap) or I4 (funds reach only allowed payees) name the rule's invariants in <code>docs/INVARIANTS.md</code>. Step numbers are the demo's stages, so a stage's governance step and its payment share one number.</p>
  </header>
  <ol class="rows" reversed>${rows}</ol>
</section>`;
}

// ─────────────────────────────────────────────────────── the governance strip

function govOutcome(v: View, b: Beat): string {
  const evalOnly = v.network === "preprod-eval";
  if (b.kind === "governance-refused") return stampEl("refused", "Refused", evalOnly ? "preprod evaluator" : "script evaluation");
  if (b.kind === "propose") return stampEl("proposed", "Proposed", evalOnly ? "evaluation ledger" : "binds now");
  if (b.kind === "apply") return evalOnly ? stampEl("passed", "Applied", "evaluation ledger") : stampEl("applied", "Applied", "after the delay");
  return stampEl("void", "Frozen", evalOnly ? "evaluation ledger" : "void at once");
}

function govItem(v: View, b: Beat): string {
  const evidence =
    b.kind === "governance-refused"
      ? carbon(v, b)
      : b.tx
        ? `<p class="txline">tx ${hashRef(b.tx, "transaction hash", explorerTx(v, b.tx))}${v.network === "preprod" && v.confirmations[b.tx] != null ? ` <span class="conf">${int(v.confirmations[b.tx]!)} confirmations</span>` : ""}</p>`
        : v.network === "preprod-eval"
          ? `<p class="txline">Evaluated by preprod, not submitted.</p>`
          : "";
  return `
    <li class="gov__item gov__item--${b.kind}">
      <span class="gov__dot" aria-hidden="true"></span>
      <p class="gov__meta"><span class="gov__actor">${esc(b.actor)}</span> · step ${b.n} · <time datetime="${esc(b.at)}">${esc(clock(b.at))}</time></p>
      <p class="gov__title">${esc(b.title)}</p>
      <div class="gov__stamp">${govOutcome(v, b)}</div>
      ${b.note ? `<p class="gov__note muted">${esc(b.note)}</p>` : ""}
      ${evidence}
    </li>`;
}

/** Effective cap vs every attempted payment, in run order: the cap drops at Propose, not at Apply. */
function capChart(v: View): string {
  const log = v.log;
  if (!log?.snapshots) return "";
  const beats = log.beats.filter((b) => (PAYMENT_KINDS.has(b.kind) && b.kind !== "control-passes") || b.kind === "propose" || b.kind === "apply" || b.kind === "freeze");
  if (beats.length < 2) return "";
  let cap = BigInt(log.snapshots.start.current.capLovelace);
  const caps: bigint[] = [];
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i]!;
    if (b.critic?.effectiveCap) cap = BigInt(b.critic.effectiveCap);
    else if (b.kind === "propose" || b.kind === "apply") {
      const nextPay = beats.slice(i + 1).find((x) => x.critic?.effectiveCap);
      if (nextPay) cap = BigInt(nextPay.critic!.effectiveCap!);
    }
    caps.push(cap);
  }
  const amounts = beats.map((b) => (b.plan ? BigInt(b.plan.total) : null));
  const max = [...caps, ...amounts.filter((a): a is bigint => a !== null)].reduce((a, b) => (b > a ? b : a), 0n);
  const W = 960, H = 330, L = 64, R = 24, T = 40, B = 44;
  const TEN = 10_000_000n;
  const top = ((max + TEN - 1n) / TEN) * TEN || TEN;
  const xs = (i: number) => L + ((W - L - R) * (i + 0.5)) / beats.length;
  const ys = (l: bigint) => T + (H - T - B) * (1 - Number((l * 10_000n) / top) / 10_000);
  // The cap changes at the centre of the beat that changed it (the propose line), not before it.
  let path = `M${L} ${ys(caps[0]!).toFixed(1)}`;
  caps.forEach((c, i) => {
    const prev = i === 0 ? c : caps[i - 1]!;
    if (c !== prev) path += `L${xs(i).toFixed(1)} ${ys(prev).toFixed(1)}L${xs(i).toFixed(1)} ${ys(c).toFixed(1)}`;
  });
  path += `L${W - R} ${ys(caps[caps.length - 1]!).toFixed(1)}`;
  const tickValues = [...new Set([0n, caps[0]!, caps[caps.length - 1]!, top].map(String))].map(BigInt);
  const ticks = tickValues.map((t) => `<g class="tick"><line x1="${L}" x2="${W - R}" y1="${ys(t).toFixed(1)}" y2="${ys(t).toFixed(1)}"/><text x="${L - 10}" y="${(ys(t) + 4).toFixed(1)}" text-anchor="end">${esc(ada(t))}</text></g>`).join("");
  const dropAt = caps.findIndex((c, i) => i > 0 && c < caps[i - 1]!);
  const dropNote = dropAt > 0 ? `<text class="dropnote" x="${(xs(dropAt) + 8).toFixed(1)}" y="${(ys(caps[dropAt - 1]!) - 8).toFixed(1)}">binds at propose</text>` : "";
  const marks = beats
    .map((b, i) => {
      if (b.kind === "propose" || b.kind === "apply" || b.kind === "freeze") {
        const x = xs(i).toFixed(1);
        const label = b.kind === "propose" ? "propose" : b.kind === "apply" ? "apply" : "freeze";
        return `<g class="gmark gmark--${b.kind}"><line x1="${x}" x2="${x}" y1="${T - 8}" y2="${H - B}"/><text x="${x}" y="${T - 14}" text-anchor="middle">${label}</text></g>`;
      }
      const a = amounts[i];
      if (a === null || a === undefined) return "";
      const ok = b.kind === "settled";
      const x = xs(i), y = ys(a);
      return `<g class="dot dot--${ok ? "ok" : "no"}"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="7"/><text x="${(x + 11).toFixed(1)}" y="${(y + 4).toFixed(1)}">${esc(ada(a))}</text><text class="dot__inv" x="${x.toFixed(1)}" y="${H - B + 20}" text-anchor="middle">${esc((b.invoice ?? "").replace("INV-", ""))}</text></g>`;
    })
    .join("");
  const firstCap = caps[0]!;
  const lastCap = caps[caps.length - 1]!;
  return `
  <figure class="capchart">
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="capchart-t capchart-d">
      <title id="capchart-t">Effective per-payment cap and every attempted payment, in run order</title>
      <desc id="capchart-d">The cap starts at ${esc(ada(firstCap))} ADA and ends at ${esc(ada(lastCap))} ADA; it drops at the guardian's proposal, before the owner applies it. Green dots ${v.network === "preprod-eval" ? "passed preprod's evaluator" : "settled"}, red dots were refused.</desc>
      ${ticks}
      <path class="capline" d="${path}"/>
      <text class="caplabel" x="${W - R}" y="${(ys(lastCap) - 10).toFixed(1)}" text-anchor="end">effective cap ${esc(ada(lastCap))} ADA</text>
      ${marks}
      ${dropNote}
      <text class="axis" x="${L - 10}" y="${T - 22}" text-anchor="end">ADA</text>
    </svg>
    <figcaption>Every attempted payment against the cap the rule enforced at that moment. Red dots under the line were refused for another reason: payee or expiry.</figcaption>
  </figure>${capMini(v, beats, caps)}`;
}

/** Narrow screens: the same fact as the chart, as one line with two figures. */
function capMini(v: View, beats: Beat[], caps: bigint[]): string {
  const drop = caps.findIndex((c, i) => i > 0 && c < caps[i - 1]!);
  if (drop < 1) return "";
  const propose = beats[drop]!;
  const apply = beats.slice(drop).find((b) => b.kind === "apply");
  return `
  <p class="capmini"><span class="capmini__from"><s>${esc(ada(caps[drop - 1]!))}</s></span><span class="capmini__arrow" aria-hidden="true">→</span><span class="capmini__to">${esc(ada(caps[drop]!))} <small>ADA</small></span><span class="capmini__txt">The effective cap drops at the guardian's proposal (step ${propose.n})${apply ? `, before the owner applies it (step ${apply.n})` : ""}.</span></p>`;
}

function governance(v: View): string {
  const beats = (v.log?.beats ?? []).filter((b) => GOV_KINDS.has(b.kind));
  const s = v.log?.snapshots?.start;
  if (beats.length === 0 && !s) return "";
  const launch = s
    ? `<li class="gov__item gov__item--launch"><span class="gov__dot" aria-hidden="true"></span><p class="gov__meta"><span class="gov__actor">owner</span> · deploy · <time datetime="${esc(s.at)}">${esc(clock(s.at))}</time></p><p class="gov__title">Mandate launched: cap ${esc(ada(s.current.capLovelace))} ADA, ${int(s.current.recipientKeyHashes.length)} allow-listed payee${s.current.recipientKeyHashes.length === 1 ? "" : "s"}, void after ${esc(day(Number(s.current.expiresAt)))}</p></li>`
    : "";
  return `
<section class="gov" aria-labelledby="gov-title">
  <header class="section-head">
    <p class="eyebrow">Governance strip · Settings propose → apply</p>
    <h2 id="gov-title">The guardian tightens. The rule enforces it before the owner applies.</h2>
    <p class="lede">Mandate Settings change in two steps: the guardian proposes, the owner applies after a delay. The rule always enforces the stricter of the current policy and a pending one, so a tightening binds at Propose and a loosening waits for Apply. The agent cannot propose for itself.</p>
  </header>
  ${capChart(v)}
  <ol class="gov__list">${launch}${beats.map((b) => govItem(v, b)).join("")}</ol>
</section>`;
}

// ───────────────────────────────────────────────────────────── receipts

function receipts(v: View): string {
  const log = v.log;
  if (!log) return "";
  const pay = log.beats.find((b) => b.kind === "settled" && b.cost);
  const rule = pay?.cost?.redeemers.find((r) => r.tag === "withdraw");
  const items: [string, string, string][] = [];
  items.push([`${int(log.agreement.agreed)} / ${int(log.agreement.checked)}`, "Critic = node", "candidates where the Critic's verdict matched the node's own script evaluation"]);
  if (rule && log.limits) items.push([pct(rule.mem, log.limits.maxTxExMem), "of the tx memory limit", `the rule's execution in one payment: ${int(rule.mem)} mem, ${int(rule.steps)} steps (limit ${int(log.limits.maxTxExMem)} mem)`]);
  if (pay?.cost) items.push([`${ada(pay.cost.feeLovelace)} ADA`, log.network === "preprod-eval" ? "payment fee (computed, not paid)" : "payment fee", `${int(pay.cost.sizeBytes)} B transaction, wallet spend + rule withdrawal`]);
  const ruleBytes = log.deployment.scriptBytes.settings_bound_limit;
  if (ruleBytes) items.push([`${int(ruleBytes)} B`, "settings_bound_limit", "the custom rule, parameters applied (flat-encoded program)"]);
  if (log.wallClockSeconds) items.push([`${log.wallClockSeconds} s`, "whole run", `${int(log.beats.length)} steps, ${log.network === "preprod-eval" ? "each evaluated by preprod" : "each submitted or evaluated"}`]);
  const file = v.network === "preprod" ? "docs/preprod-demo-log.json" : v.network === "preprod-eval" ? "docs/preprod-eval-demo-log.json" : "off-chain/.demo/devnet-demo-log.json";
  return `
<section class="receipts" aria-labelledby="receipts-title">
  <h2 id="receipts-title" class="eyebrow">Receipts from this run</h2>
  <dl class="receipts__grid">${items.map(([n, k, d]) => `<div class="receipt"><dt>${esc(k)}</dt><dd><span class="receipt__n" data-count>${esc(n)}</span><span class="receipt__d">${esc(d)}</span></dd></div>`).join("")}</dl>
  <p class="receipts__src muted">Computed from <code>${file}</code>, recorded ${esc(stamp(log.startedAt))}.</p>
</section>`;
}

function deploySteps(v: View): string {
  if (v.deploySteps.length === 0) return "";
  return `
<section class="deploy" aria-labelledby="deploy-title">
  <h2 id="deploy-title" class="eyebrow">Deployment on preprod</h2>
  <ol class="deploy__list">${v.deploySteps.map((s) => `<li><span>${esc(s.step)}</span>${hashRef(s.tx, "transaction hash", explorerTx(v, s.tx))}${v.confirmations[s.tx] != null ? ` <span class="conf">${int(v.confirmations[s.tx]!)} conf.</span>` : ""}</li>`).join("")}</ol>
</section>`;
}

// ──────────────────────────────────────────────────────── notice + empty

function notice(v: View): string {
  const tip = v.source.tip;
  const tipText = tip ? `tip epoch ${int(tip.epoch)}, block ${int(tip.block)}` : "";
  if (v.network === "preprod" && v.source.kind === "none") {
    return `
<section class="empty" aria-labelledby="empty-title">
  <p class="eyebrow">Preprod</p>
  <h2 id="empty-title">No mandate on preprod yet.</h2>
  <p>The deployment record <code>off-chain/deployments/preprod.json</code> does not exist on this machine. Deploying needs test ADA on the deployer key in <code>~/.config/cardano/</code>, then:</p>
  <pre class="cmd"><code>just deploy-preprod
just demo --preprod</code></pre>
  <p>This page then reads the wallet balance and the Mandate Settings datum from preprod on every load.${tip ? ` Preprod answered just now through ${esc(v.source.provider)}: ${esc(tipText)}.` : ""}</p>
  ${v.available["preprod-eval"].has ? `<p><a class="btn btn--ink" href="/?net=preprod-eval">See the same scripts run through preprod's evaluator</a></p>` : ""}
  ${v.source.errors.length ? `<p class="err">${v.source.errors.map(esc).join("<br>")}</p>` : ""}
</section>`;
  }
  if (v.source.kind === "none") {
    return `
<section class="empty" aria-labelledby="empty-title">
  <p class="eyebrow">${esc(NETWORK_LABEL[v.network].name)}</p>
  <h2 id="empty-title">No mandate on this network yet: run <code>just demo</code>.</h2>
  <p>${esc(v.available[v.network].hint)}</p>
</section>`;
  }
  const parts: string[] = [];
  if (v.network === "preprod-eval") {
    return `<aside class="notice" role="note"><details><summary><strong>Recorded through preprod's own script evaluator.</strong> Nothing was submitted: no transaction hashes, and PASSED is not SETTLED.</summary><p>Every transaction of the deploy and the demo was built against preprod's protocol parameters and evaluated by preprod (Ogmios via Koios, keyless) over an in-memory ledger; balances and fees on this tab belong to that ledger. Details: <code>docs/PREPROD-EVALUATION.md</code>.${v.available.preprod.has ? "" : " The preprod deployment itself waits on test ADA."}</p></details></aside>`;
  } else if (v.network === "devnet") {
    parts.push(
      v.source.kind === "live"
        ? `<strong>Live from the local Yaci devnet</strong> that ran <code>just demo</code>; the attempts below are that run's log. Devnet transactions have no public explorer.`
        : `<strong>Recorded on a local Yaci devnet</strong> by <code>just demo</code>; the devnet is gone, so the mandate shows the run's last chain read. Devnet transactions have no public explorer.`,
    );
  } else if (v.source.kind === "recorded") {
    parts.push(`<strong>Preprod could not be read just now</strong>; the mandate shows the last recorded run.`);
  }
  if (v.source.errors.length) parts.push(`<span class="err">${v.source.errors.map(esc).join(" · ")}</span>`);
  return parts.length ? `<aside class="notice" role="note"><p>${parts.join(" ")}</p></aside>` : "";
}

// ─────────────────────────────────────────────────────────────── the page

function masthead(v: View): string {
  const tabs = (Object.keys(NETWORK_LABEL) as NetworkKey[])
    .map((n) => {
      const a = v.available[n];
      const cur = n === v.network;
      return `<a class="tab${cur ? " tab--on" : ""}${a.has ? "" : " tab--empty"}" href="/?net=${n}"${cur ? ' aria-current="page"' : ""} title="${esc(a.hint)}"><span class="tab__n">${esc(NETWORK_LABEL[n].name)}</span><span class="tab__s">${esc(a.has ? NETWORK_LABEL[n].sub : "no data")}</span></a>`;
    })
    .join("");
  const tip = v.source.tip;
  const src =
    v.source.kind === "live"
      ? `Read from ${esc(v.source.provider)}${tip ? ` · epoch ${int(tip.epoch)} · block ${int(tip.block)}` : ""} · <time datetime="${esc(v.source.readAt)}" data-ago>${esc(clock(v.source.readAt))} UTC</time>`
      : v.source.kind === "recorded"
        ? `Recorded run · ${esc(v.source.provider)} · ${esc(stamp(v.source.recordedAt ?? v.source.readAt))}`
        : `${esc(v.source.provider)}${tip ? ` · epoch ${int(tip.epoch)} · block ${int(tip.block)}` : ""}`;
  return `
<header class="mast">
  <div class="mast__brand">
    <h1 class="mast__word">Mandate</h1>
    <p class="mast__tag">An AI agent pays from a Cardano smart wallet, but only inside a mandate its spending rule enforces and a guardian can tighten.</p>
  </div>
  <nav class="tabs" aria-label="Network">${tabs}</nav>
  <p class="mast__src" id="source" data-live-region><span class="srcdot srcdot--${v.source.kind}" aria-hidden="true"></span><span>${src}</span></p>
</header>`;
}

const INK_FILTER = `<svg class="defs" aria-hidden="true" focusable="false"><defs>
<filter id="ink" x="-10%" y="-20%" width="120%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="2.2" xChannelSelector="R" yChannelSelector="G" result="d"/><feTurbulence type="fractalNoise" baseFrequency="0.35" numOctaves="1" seed="3" result="m"/><feColorMatrix in="m" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1.7 1.6" result="holes"/><feComposite in="d" in2="holes" operator="in"/></filter>
<filter id="ink-soft" x="-10%" y="-20%" width="120%" height="140%"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="1.2" xChannelSelector="R" yChannelSelector="G"/></filter>
</defs></svg>`;

export function renderMain(v: View): string {
  return `${notice(v)}${cheque(v)}${pair(v)}${ledger(v)}${governance(v)}${deploySteps(v)}${receipts(v)}`;
}

export function renderPage(v: View): string {
  const title = `Mandate · ${NETWORK_LABEL[v.network].name}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="Mandate dashboard: the wallet, the on-chain mandate, every payment attempt and the governance that tightened it.">
<link rel="preload" href="/static/fonts/bodoni-moda.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/static/fonts/ibm-plex-sans.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/styles.css">
<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<script src="/static/app.js" defer></script>
</head>
<body data-net="${esc(v.network)}" data-live="${v.source.kind === "live" ? "1" : "0"}">
<a class="skip" href="#main">Skip to the dashboard</a>
${INK_FILTER}
<div class="page">
${masthead(v)}
<main id="main">${renderMain(v)}</main>
<footer class="foot">
  <p>Reproduce: <code>just demo</code> (local devnet) · <code>just demo --preprod-eval</code> (preprod's evaluator, no test ADA) · <code>just deploy-preprod &amp;&amp; just demo --preprod</code> (preprod) · <code>just frontend</code> (this page).</p>
  <p class="muted">Nothing on this page is sample data: the mandate is read from the chain or from the named run's log; refusals are evaluation results and never reach a block.</p>
</footer>
</div>
</body>
</html>`;
}
