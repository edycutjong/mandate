# Test results

Measured run, 2026-12-12, on the author's machine (macOS, arm64; Yaci DevKit
0.12, Aiken v1.1.24, Node 22):

```bash
CARDANO_INIT_REQUIRE_DEVNET=1 just test     # exit 0, 222 s wall clock end to end (after `just build`)
```

`CARDANO_INIT_REQUIRE_DEVNET=1` turns the devnet's graceful skip into a hard
failure, so a green run proves the devnet came up and the e2e suite ran.

| Stage | Result |
|---|---|
| `aiken check` (on-chain) | 193 checks, 0 failed: 113 `settings_bound_limit`, 12 governance, 35 `tighten_guard`, 10 stacked with the stock period limit, 23 vulnerability classes (3 of them cost measurements) |
| mutation test (`just -f on-chain/Justfile mutate`) | 49 killed, 0 survived, 0 invalid of 49 ([`INVARIANTS.md`](INVARIANTS.md#mutation-test)) |
| off-chain unit tests (no devnet) | 82 passed: 13 Mandate (`off-chain/src/mandate/mandate.test.ts`), 23 agent evals (`off-chain/src/agent/eval.test.ts`), 33 evaluation ledger (`off-chain/src/demo/shadow.test.ts`), 9 dashboard render (`frontend/src/render.test.ts`), 4 docs-vs-code counts (`off-chain/src/docs.test.ts`); the 29 devnet tests skip without a devnet |
| devnet smoke test (`devnet/integration.test.mjs`) | passed: indexer serving, blueprint with 6 validator entries loaded |
| devnet e2e (`off-chain/src/mandate.integration.test.ts`) | 22 passed in 95.1 s |
| devnet agents e2e (`off-chain/src/agent/agent.integration.test.ts`) | 7 passed in 71.5 s: the `just demo` scenario step by step, then critic-vs-node agreement fixtures |
| total vitest under `just test` | 111 passed (7 files) |

Log of this run: `CARDANO_INIT_REQUIRE_DEVNET=1 just test` on 2026-12-12 after the guard's Settings-input requirement, the evaluator-answer checks and the deployed-wallet datum check landed.
The step-by-step e2e section below is from the same run.

## Agents: the Critic against the node

The Critic (`off-chain/src/agent/critic.ts`) re-implements the rule's checks
off-chain on the decoded transaction bytes. The agents e2e suite builds real
transactions on the devnet, unevaluated, and asserts that the Critic's verdict
equals Ogmios' script evaluation of the same signed transaction: `ok` exactly
when no script fails; when it flags, the rule fails with the Critic's first
reason. 7 candidates come from the demo scenario (INV-1042 settles, INV-1043
drain, its 12 ADA control, INV-1045 refund skim, INV-1044 before and after the
apply, INV-1046 settles under the new cap), plus 8 fixtures:

| Fixture | Critic | Node trace |
|---|---|---|
| exactly the 10 ADA cap | ok | (no failure) |
| cap + 1 lovelace | `OverCap` (I3) | `mandate: payment exceeds the per-payment cap` |
| no Settings reference input | `MissingSettings` (I1) | `mandate: no Mandate Settings reference input` |
| 5 ADA payment + 3 ADA skimmed into the agent's change | `UnapprovedOutflow` (I4) | `mandate: wallet funds reach a non-allow-listed address` |
| an NFT-less decoy input at the wallet address | `DecoyWalletInput` (I6) | `mandate: wallet-address input without the wallet NFT` (and the wallet core fails) |
| latest valid time == `expires_at` (to the millisecond) | ok | (no failure) |
| latest valid time one slot past `expires_at` | `Expired` (I7) | `mandate: mandate expired` |
| 5 ADA after a guardian freeze proposal | `Expired` (I7 via I11) | `mandate: mandate expired` |

The offline evals (`just eval-agents`, 23 tests) cover nine core cases (an
allow-listed payment, the maximum drain, exactly the cap, the cap + 1 lovelace,
a wallet-funded extra output, an expired mandate, malformed Settings, a payment
after a tighten, memo text variants), the I11 ratchet in both directions, I5,
I6 and I1 (including a Settings UTxO carrying a foreign token), and a drift guard:
every trace string the Critic expects is asserted to appear verbatim in
`on-chain/lib/mandate_rule.ak`.

The mutation test is not part of `just test`:
`just -f on-chain/Justfile mutate` → 49 killed, 0 survived, 0 invalid of 49 mutants
([`INVARIANTS.md`](INVARIANTS.md#mutation-test)).

## The e2e run, step by step

Every step of that run, from its record (`off-chain/.e2e/last-run.json`,
written by the suite, gitignored). Devnet transaction hashes are ephemeral:
the devnet is torn down after the run. Script hashes differ per run (fresh
seeds and keys).

| Step | Outcome |
|---|---|
| launch Settings #1 (wallet config) | settled `e9467f58a4d40c9c…` |
| register the tighten_guard stake credential | settled `9767d2d4d959383b…` |
| launch Mandate Settings #2 (cap 25 ADA) | settled `7b3403ab8f4d14d2…` |
| mint wallet (spenders = {settings_bound_limit}, depositors = {asset_deposit_allow_list []}) | settled `5efc3749ca1abf7c…` |
| deposit 200 ADA into wallet | settled `50223757720d5f93…` |
| mint wallet2 (spenders = {settings_bound_limit}, depositors = {asset_deposit_allow_list []}) | settled `a8fdc0849dd89356…` |
| deposit 50 ADA into wallet2 | settled `3b5856ca1d2f0160…` |
| PASS legitimate 12 ADA payment | settled `b11d69548f60fae3…` |
| A5 10 ADA to an attacker address | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass (5 ADA paid, 15 ADA skimmed, 20 ADA net under the cap) | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| A4 40 ADA over the 25 ADA cap | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A4 40 ADA, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: payment exceeds the per-payment cap` |
| A2 no Mandate Settings reference input | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| agent launches a look-alike Settings | settled `bb1eabf1167501ae…` |
| A2 40 ADA to the attacker under the look-alike Settings | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| publish reference scripts (wallet validator + rule) | settled `e78639d117d5c76e…` |
| publish reference scripts (wallet validator + rule) | settled `6d433815a9846bdc…` |
| A1 two wallets lose 20 ADA each, one 20 ADA merchant output | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A1 double satisfaction, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address`; withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| agent sends a 10 ADA NFT-less decoy without a datum | settled `fa69debe8b3fac6f…` |
| A1 payment spending the decoy without a datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy without a datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| agent sends a 10 ADA NFT-less decoy carrying a copy of the wallet datum | settled `fcacbe0270135f82…` |
| A1 payment spending the decoy carrying a copy of the wallet datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy carrying a copy of the wallet datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| A3 agent proposes cap 1000 ADA through the guard | refused at evaluation — REWARD: `guard: neither the owner nor the guardian signed` |
| A3 agent proposes with its own key as propose_auth | refused at evaluation — SPEND: (no trace: library validator) |
| A11 guardian proposes cap 30 ADA (looser) | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| A11 guardian loosening, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `guard: the guardian may only tighten the mandate` |
| owner proposes cap 50 ADA (loosen) | settled `df1ff5a8830b21f0…` |
| I11 40 ADA while a 50 ADA cap is only pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| guardian proposes cap 10 ADA (tighten) | settled `d55f13af3b2e6d52…` |
| I11 12 ADA while a 10 ADA cap is pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A3 owner applies before next_apply | refused at evaluation — SPEND: (no trace: library validator) |
| A3 early apply, submitted unevaluated | refused by the node (phase 2: True; failing: SpendingScript) — Ogmios: spend: (no trace) |
| A3 guardian applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent closes Mandate Settings | refused at evaluation — SPEND: (no trace: library validator) |
| A3 guardian closes Mandate Settings | refused at evaluation — SPEND: (no trace: library validator) |
| owner applies cap 10 ADA | settled `cd47cac091b8ae9a…` |
| 12 ADA after the tighten | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| PASS 8 ADA under the tightened cap | settled `0223c5be01cafbe0…` |
| guardian proposes expires_at = now (freeze) | settled `883f9a3ab72aa74b…` |
| 5 ADA after the freeze proposal | refused at evaluation — REWARD: `mandate: mandate expired` |
| A11 guardian re-proposes the old expiry over its freeze | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| owner overwrites the freeze (current policy, cap + 1 lovelace) | settled `525faffbc4ac221b…` |
| PASS 8 ADA after the owner lifted the freeze | settled `224d1f66286185a6…` |
| mint a stacked wallet (spenders = {settings_bound_limit, lovelace_spending_period_limit 20 ADA/day}) | settled `ec6ba042d816d1aa…` |
| deposit 60 ADA into the stacked wallet | settled `f7cce3f0ba2c8b33…` |
| PASS stacked payment 1: 8 ADA (day total 8 ADA) | settled `8ce1cda13d8a3adc…` |
| PASS stacked payment 2: 8 ADA (day total 16 ADA) | settled `3211ccb9c4709e15…` |
| stacked payment 3: 8 ADA (day total 24 > 20 ADA) | refused at evaluation — REWARD: (no trace: library validator) |
| stacked payment 3 submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: (no trace) |
| stacked 11 ADA over the 10 ADA cap, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, RewardingScript) — Ogmios: withdraw: `mandate: payment exceeds the per-payment cap`; withdraw: (no trace) |
| a non-member key deposits 1 ADA into the wallet | settled `816bc84d30ac1b17…` |
| dust deposit: 1,000 minted tokens into the wallet | refused at evaluation — REWARD: (no trace: library validator) |
| dust deposit, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: (no trace) |
| PASS 8 ADA after the ADA deposit and the refused dust deposit | settled `0538bd671cb1c50b…` |
