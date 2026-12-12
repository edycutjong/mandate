# Mandate dashboard

```sh
just frontend          # http://127.0.0.1:5173
```

One command from the repository root. No build step, no framework and no dependencies of its own: a `node:http`
server renders the page from the off-chain package's own decoders (`off-chain/src/mandate`) and runs on that
package's `tsx`. The first run installs the off-chain dependencies if they are missing.

## What it shows

Laid out as a cheque and its counterfoil:

- **The cheque (the mandate):** the wallet balance, then "pay only to" (the allow-list), "not exceeding" (the per-payment
  cap, in figures and in words) and "void after" (the expiry), decoded from the Mandate Settings datum. A pending
  proposal is shown in pencil. A tighter one binds at once, because the rule enforces the stricter of `current` and
  `next`. A cap changed by propose → apply is shown struck through, with the new figure beside it. A freeze stamps the cheque VOID.
- **The stamp pair:** the first payment that went through next to the drain attempt whose invoice memo names another
  address, with the Planner's intent, the Critic's flag and the node's evaluation error.
- **The counterfoil:** every payment attempt, newest first. Settled rows link to the explorer (preprod). Refused rows print
  the script evaluation result and are labelled as not on-chain: a refused transaction never reaches a block.
- **The governance strip:** the effective cap against every attempted payment, and each Settings step (propose, the
  refused early and self-applies, apply, freeze) with its transaction or its refusal.
- **Receipts:** figures computed from the run's log (Critic/node agreement, the rule's execution units against the
  network's limit, fee, script size, run time).

## Where the data comes from

| Tab | Source | Live? |
|---|---|---|
| Preprod | `off-chain/deployments/preprod.json` (written by `just deploy-preprod`) names the wallet and the Settings. The balance and the Settings datum are read from preprod on every load (15 s cache), and every recorded transaction's confirmations come from Koios. The attempts come from `docs/preprod-demo-log.json` (`just demo --preprod`). | yes |
| Preprod evaluator | `docs/preprod-eval-demo-log.json`: `just demo --preprod-eval`, the same deploy and demo evaluated by preprod's own script evaluator over an in-memory ledger. Nothing in it was submitted, so it has no transaction hashes, and its payments are stamped PASSED, never SETTLED. | recorded |
| Devnet | `off-chain/.demo/` (local, gitignored) from `just demo`. While the Yaci devnet that ran it still answers, the mandate is read from it live. | while it runs |

A tab with no data shows an empty state that names the command that creates the data. Nothing is sample data.

## Configuration

Every setting is optional. With none set, the dashboard reads preprod through Koios without a key. Copy
`frontend/.env.example` to `frontend/.env.local` (gitignored) or export the variables:
`MANDATE_NETWORK` (the tab that opens first), `MANDATE_PROVIDER` (`koios` or `blockfrost`), `KOIOS_API_KEY`,
`BLOCKFROST_PROJECT_ID`, `YACI_INDEXER_URL`, `HOST`, `PORT`.

## Tests

`frontend/src/render.test.ts` runs with the off-chain suite (`just test`, or `just -f frontend/Justfile test`). It
checks the formatting, the empty state, explorer links on preprod only, PASSED never rendered as SETTLED, escaping
of memo text, the pending-proposal and VOID states, and loading the committed evaluator run. `just build` typechecks the dashboard.

Fonts: Bodoni Moda and IBM Plex, both SIL Open Font License 1.1 (`public/fonts/OFL-*.txt`).
