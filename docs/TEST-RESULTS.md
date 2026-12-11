# Test results

Measured run, 2026-12-12, on the author's machine (macOS, arm64; Yaci DevKit
0.12, Aiken v1.1.24, Node 22):

```bash
CARDANO_INIT_REQUIRE_DEVNET=1 just test     # exit 0, 124 s wall clock end to end
```

`CARDANO_INIT_REQUIRE_DEVNET=1` turns the devnet's graceful skip into a hard
failure, so a green run proves the devnet came up and the e2e suite ran.

| Stage | Result |
|---|---|
| `aiken check` (on-chain) | 150 checks, 0 failed: 113 `settings_bound_limit`, 11 governance, 26 `tighten_guard` |
| off-chain unit tests (no devnet) | 9 passed (`off-chain/src/mandate/mandate.test.ts`); the 20 e2e scenarios skip without a devnet |
| devnet smoke test (`devnet/integration.test.mjs`) | passed: indexer serving, blueprint with 6 validator entries loaded |
| devnet e2e (`off-chain/src/mandate.integration.test.ts`) | 20 passed in 83.8 s: 20 transactions settled, 27 rejections recorded |

The mutation test is not part of `just test` (about 2 minutes):
`just -f on-chain/Justfile mutate` → 44 killed, 0 survived of 44 mutants
([`INVARIANTS.md`](INVARIANTS.md#mutation-test)).

## The e2e run, step by step

Every step of that run, from its record (`off-chain/.e2e/last-run.json`,
written by the suite, gitignored). Devnet transaction hashes are ephemeral:
the devnet is torn down after the run. Script hashes differ per run (fresh
seeds and keys).

| Step | Outcome |
|---|---|
| launch Settings #1 (wallet config) | settled `93aeb70b0e8d9bea…` |
| register the tighten_guard stake credential | settled `5fe96387c3e30e74…` |
| launch Mandate Settings #2 (cap 25 ADA) | settled `ff04832bacd6b4a5…` |
| mint wallet (spenders = {settings_bound_limit}) | settled `8629a3b384251ebf…` |
| deposit 200 ADA into wallet | settled `a12fd5c4411e777c…` |
| mint wallet2 (spenders = {settings_bound_limit}) | settled `e35ab134f35f2394…` |
| deposit 50 ADA into wallet2 | settled `dc70af22169c98c0…` |
| PASS legitimate 12 ADA payment | settled `deb7c4ae4305d82b…` |
| A5 10 ADA to an attacker address | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass (5 ADA paid, 30 ADA skimmed) | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| A4 40 ADA over the 25 ADA cap | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A4 40 ADA, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: payment exceeds the per-payment cap` |
| A2 no Mandate Settings reference input | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| agent launches a look-alike Settings | settled `3f38054ab03e9393…` |
| A2 40 ADA to the attacker under the look-alike Settings | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| publish reference scripts (wallet validator + rule) | settled `dd7e34edb03e928f…` |
| publish reference scripts (wallet validator + rule) | settled `e742022decbc78b8…` |
| A1 two wallets lose 20 ADA each, one 20 ADA merchant output | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A1 double satisfaction, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address`; withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| agent sends a 10 ADA NFT-less decoy without a datum | settled `a9a106e5d12a4a03…` |
| A1 payment spending the decoy without a datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy without a datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| agent sends a 10 ADA NFT-less decoy carrying a copy of the wallet datum | settled `4d8beaad728d8b4a…` |
| A1 payment spending the decoy carrying a copy of the wallet datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy carrying a copy of the wallet datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| A3 agent proposes cap 1000 ADA through the guard | refused at evaluation — REWARD: `guard: neither the owner nor the guardian signed` |
| A3 agent proposes with its own key as propose_auth | refused at evaluation — SPEND: (no trace: library validator) |
| A11 guardian proposes cap 30 ADA (looser) | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| A11 guardian loosening, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `guard: the guardian may only tighten the mandate` |
| owner proposes cap 50 ADA (loosen) | settled `9f8a767af6b0f345…` |
| I11 40 ADA while a 50 ADA cap is only pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| guardian proposes cap 10 ADA (tighten) | settled `c3d5e844bd4b2aa8…` |
| I11 12 ADA while a 10 ADA cap is pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A3 owner applies before next_apply | refused at evaluation — SPEND: (no trace: library validator) |
| A3 early apply, submitted unevaluated | refused by the node (phase 2: True; failing: SpendingScript) — Ogmios: spend: (no trace) |
| A3 guardian applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent closes Mandate Settings | refused at evaluation — SPEND: (no trace: library validator) |
| owner applies cap 10 ADA | settled `88bc7b638b04c188…` |
| 12 ADA after the tighten | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| PASS 8 ADA under the tightened cap | settled `33390c291407a6db…` |
| guardian proposes expires_at = now (freeze) | settled `a204bb22798bb15b…` |
| 5 ADA after the freeze proposal | refused at evaluation — REWARD: `mandate: mandate expired` |
| A11 guardian re-proposes the old expiry over its freeze | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| owner overwrites the freeze (current policy, cap + 1 lovelace) | settled `9597243c4c41d63f…` |
| PASS 8 ADA after the owner lifted the freeze | settled `adb8dc2fdf26e921…` |
