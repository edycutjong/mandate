// Pure formatting helpers for the dashboard (no I/O).

export const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Lovelace (decimal string or bigint) → ADA with thousands separators, trailing zeros trimmed. */
export function ada(lovelace: string | bigint): string {
  const l = BigInt(lovelace);
  const neg = l < 0n;
  const abs = neg ? -l : l;
  const whole = (abs / 1_000_000n).toLocaleString("en-US");
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Lovelace with thin grouping, for the data face. */
export const lovelace = (l: string | bigint): string => BigInt(l).toLocaleString("en-US");

const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function under1000(n: number): string {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts: string[] = [];
  if (h) parts.push(`${ONES[h]} hundred`);
  if (r) parts.push(r < 20 ? ONES[r]! : `${TENS[Math.floor(r / 10)]}${r % 10 ? `-${ONES[r % 10]}` : ""}`);
  return parts.join(" and ");
}

/** An integer in words, as written on a cheque ("one thousand two hundred and five"). */
export function words(n: bigint): string {
  if (n === 0n) return "zero";
  const scales = ["", " thousand", " million", " billion", " trillion"];
  const groups: string[] = [];
  let rest = n;
  let i = 0;
  while (rest > 0n && i < scales.length) {
    const g = Number(rest % 1000n);
    if (g) groups.unshift(`${under1000(g)}${scales[i]}`);
    rest /= 1000n;
    i++;
  }
  if (rest > 0n) return n.toLocaleString("en-US");
  return groups.join(" ");
}

/** The cheque's amount line: "Twelve ada and 500,000 lovelace" / "Ten ada only". */
export function adaInWords(l: string | bigint): string {
  const v = BigInt(l);
  const whole = v / 1_000_000n;
  const frac = v % 1_000_000n;
  const w = words(whole);
  const head = w.charAt(0).toUpperCase() + w.slice(1);
  return frac === 0n ? `${head} ada only` : `${head} ada and ${frac.toLocaleString("en-US")} lovelace`;
}

export const short = (h: string, head = 8, tail = 6): string => (h.length > head + tail + 1 ? `${h.slice(0, head)}…${h.slice(-tail)}` : h);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");

/** "12 Dec 2026" (UTC). */
export function day(t: string | number | Date): string {
  const d = new Date(t);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "00:58:29" (UTC). */
export function clock(t: string | number | Date): string {
  const d = new Date(t);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** "12 Dec 2026, 00:58 UTC". */
export const stamp = (t: string | number | Date): string => {
  const d = new Date(t);
  return `${day(d)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
};

/** A duration in ms as "2 min", "1 h 5 min", "30 days". */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ""}`;
  return `${Math.round(h / 24)} days`;
}

export const pct = (part: number, whole: number): string => {
  const p = (part / whole) * 100;
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
};

export const int = (n: number): string => n.toLocaleString("en-US");
