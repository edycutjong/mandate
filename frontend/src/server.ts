// `just frontend`: the Mandate dashboard on http://127.0.0.1:5173 (PORT/HOST to change).
// No framework and no build step: node:http, server-rendered HTML, one small
// script for copy buttons, the stamp replay and the live refresh.

import { existsSync, readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import { renderMain, renderPage } from "./render.js";
import { configFromEnv, defaultNetwork, loadView, NETWORKS, type NetworkKey, parseEnv, REPO, type View } from "./state.js";

const FRONTEND = join(REPO, "frontend");
const PUBLIC = join(FRONTEND, "public");

// frontend/.env.local (gitignored) under the process environment; see frontend/.env.example.
const local = join(FRONTEND, ".env.local");
const env = { ...(existsSync(local) ? parseEnv(readFileSync(local, "utf8")) : {}), ...process.env };
const config = configFromEnv(env);
const port = Number(env.PORT ?? 5173);
const host = env.HOST ?? "127.0.0.1";
const CACHE_MS = 15_000;

const TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const cache = new Map<NetworkKey, { at: number; view: Promise<View> }>();
function view(net: NetworkKey): Promise<View> {
  const hit = cache.get(net);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.view;
  const v = loadView(net, config);
  cache.set(net, { at: Date.now(), view: v });
  v.catch(() => cache.delete(net));
  return v;
}

function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain", "method not allowed");
    if (url.pathname.startsWith("/static/")) {
      const rel = normalize(url.pathname.slice("/static/".length));
      const file = join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + sep) || !existsSync(file) || !TYPES[extname(file)]) return send(res, 404, "text/plain", "not found");
      return send(res, 200, TYPES[extname(file)]!, readFileSync(file), { "cache-control": "no-cache" });
    }
    const q = url.searchParams.get("net");
    const net: NetworkKey = NETWORKS.includes(q as NetworkKey) ? (q as NetworkKey) : defaultNetwork(config);
    if (url.pathname === "/api/state") {
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(await view(net), null, 2));
    }
    if (url.pathname === "/fragment") {
      return send(res, 200, "text/html; charset=utf-8", renderMain(await view(net)));
    }
    if (url.pathname === "/") {
      return send(res, 200, "text/html; charset=utf-8", renderPage(await view(net)));
    }
    if (url.pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    return send(res, 404, "text/plain", "not found");
  } catch (e) {
    console.error(e);
    return send(res, 500, "text/plain; charset=utf-8", `dashboard error: ${(e as Error).message}`);
  }
});

server.listen(port, host, () => {
  const a = (["preprod", "preprod-eval", "devnet"] as NetworkKey[]).map((n) => `${n}${n === defaultNetwork(config) ? " (default)" : ""}`).join(", ");
  console.log(`Mandate dashboard: http://${host}:${port}/  ·  networks: ${a}  ·  preprod provider: ${config.provider}`);
});
