// The cheque's security print: a guilloché rosette and border band whose
// curve parameters are read from the wallet's script hash, so every Mandate
// wallet prints a different (and reproducible) pattern. Pure SVG strings.

const bytes = (hex: string): number[] => {
  const clean = /^[0-9a-f]+$/i.test(hex) && hex.length >= 16 ? hex : "6d616e64617465"; // "mandate"
  const out: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  return out;
};

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const f = (n: number) => n.toFixed(1);

/** One closed hypotrochoid, centred at (cx, cy), scaled to `radius`. */
function hypotrochoid(R: number, r: number, d: number, cx: number, cy: number, radius: number, steps: number): string {
  const turns = r / gcd(R, r);
  const k = radius / (R - r + d);
  const pts: string[] = [];
  const n = Math.min(steps * turns, 1400);
  for (let i = 0; i <= n; i++) {
    const t = (i / n) * 2 * Math.PI * turns;
    const x = (R - r) * Math.cos(t) + d * Math.cos(((R - r) / r) * t);
    const y = (R - r) * Math.sin(t) - d * Math.sin(((R - r) / r) * t);
    pts.push(`${f(cx + x * k)} ${f(cy + y * k)}`);
  }
  return `M${pts.join("L")}Z`;
}

/** The rosette printed behind the cheque's balance. */
export function rosette(seedHex: string, size = 320): string {
  const b = bytes(seedHex);
  const c = size / 2;
  const curves = [0, 1, 2].map((i) => {
    const R = 60 + (b[i * 3]! % 24);
    let r = 7 + (b[i * 3 + 1]! % 17);
    if (R % r === 0) r += 1;
    const d = 10 + (b[i * 3 + 2]! % 30);
    return `<path d="${hypotrochoid(R, r, d, c, c, c * (0.98 - i * 0.2), 120)}"/>`;
  });
  return `<svg class="rosette" viewBox="0 0 ${size} ${size}" aria-hidden="true" focusable="false">${curves.join("")}</svg>`;
}

/** The interlaced wave band along the cheque's edge. */
export function band(seedHex: string, width = 1200, height = 28): string {
  const b = bytes(seedHex);
  const lines: string[] = [];
  const waves = 3 + (b[10]! % 3);
  for (let i = 0; i < 7; i++) {
    const phase = (i / 7) * Math.PI * 2 + (b[11]! / 255) * Math.PI;
    const k = (Math.PI * 2 * (18 + (b[12]! % 10))) / width;
    const pts: string[] = [];
    for (let x = 0; x <= width; x += 6) {
      const y = height / 2 + (height / 2 - 2) * Math.sin(k * x + phase) * Math.cos((waves * Math.PI * x) / width + i * 0.4);
      pts.push(`${x} ${f(y)}`);
    }
    lines.push(`<path d="M${pts.join("L")}"/>`);
  }
  return `<svg class="band" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${lines.join("")}</svg>`;
}
