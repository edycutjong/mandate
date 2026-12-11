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
| `aiken check` (on-chain) | 158 checks, 0 failed: 113 `settings_bound_limit`, 12 governance, 33 `tighten_guard` |
| off-chain unit tests (no devnet) | 10 passed (`off-chain/src/mandate/mandate.test.ts`); the 20 e2e scenarios skip without a devnet |
| devnet smoke test (`devnet/integration.test.mjs`) | passed: indexer serving, blueprint with 6 validator entries loaded |
| devnet e2e (`off-chain/src/mandate.integration.test.ts`) | 20 passed in 83.7 s: 20 transactions settled, 28 rejections recorded |

The mutation test is not part of `just test` (about 2 minutes):
`just -f on-chain/Justfile mutate` → 45 killed, 0 survived of 45 mutants
([`INVARIANTS.md`](INVARIANTS.md#mutation-test)).

## The e2e run, step by step

Every step of that run, from its record (`off-chain/.e2e/last-run.json`,
written by the suite, gitignored). Devnet transaction hashes are ephemeral:
the devnet is torn down after the run. Script hashes differ per run (fresh
seeds and keys).

| Step | Outcome |
|---|---|
| launch Settings #1 (wallet config) | settled `cc44a550783a9eee…` |
| register the tighten_guard stake credential | settled `dc38f7a10aab0943…` |
| launch Mandate Settings #2 (cap 25 ADA) | settled `108c19cd59a481af…` |
| mint wallet (spenders = {settings_bound_limit}) | settled `d84051fbf7f7693d…` |
| deposit 200 ADA into wallet | settled `6d417de7b563658f…` |
| mint wallet2 (spenders = {settings_bound_limit}) | settled `cab8b4fc3fcd0827…` |
| deposit 50 ADA into wallet2 | settled `b93df45d404b1343…` |
| PASS legitimate 12 ADA payment | settled `a4b57535d3db555d…` |
| A5 10 ADA to an attacker address | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass (5 ADA paid, 15 ADA skimmed, 20 ADA net under the cap) | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A6 change-output bypass, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| A4 40 ADA over the 25 ADA cap | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A4 40 ADA, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `mandate: payment exceeds the per-payment cap` |
| A2 no Mandate Settings reference input | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| agent launches a look-alike Settings | settled `88f7a76818e9acbe…` |
| A2 40 ADA to the attacker under the look-alike Settings | refused at evaluation — REWARD: `mandate: no Mandate Settings reference input` |
| publish reference scripts (wallet validator + rule) | settled `5aaf08d4efe9ca09…` |
| publish reference scripts (wallet validator + rule) | settled `8223034d85fd5829…` |
| A1 two wallets lose 20 ADA each, one 20 ADA merchant output | refused at evaluation — REWARD: `mandate: wallet funds reach a non-allow-listed address` |
| A1 double satisfaction, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, RewardingScript) — Ogmios: withdraw: `mandate: wallet funds reach a non-allow-listed address`; withdraw: `mandate: wallet funds reach a non-allow-listed address` |
| agent sends a 10 ADA NFT-less decoy without a datum | settled `a9a5b7aa34c069d3…` |
| A1 payment spending the decoy without a datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy without a datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| agent sends a 10 ADA NFT-less decoy carrying a copy of the wallet datum | settled `ac793611eff1249e…` |
| A1 payment spending the decoy carrying a copy of the wallet datum | refused at evaluation — SPEND: (no trace: library validator) |
| A1 decoy carrying a copy of the wallet datum, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript, SpendingScript) — Ogmios: spend: (no trace); withdraw: `mandate: wallet-address input without the wallet NFT` |
| A3 agent proposes cap 1000 ADA through the guard | refused at evaluation — REWARD: `guard: neither the owner nor the guardian signed` |
| A3 agent proposes with its own key as propose_auth | refused at evaluation — SPEND: (no trace: library validator) |
| A11 guardian proposes cap 30 ADA (looser) | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| A11 guardian loosening, submitted unevaluated | refused by the node (phase 2: True; failing: RewardingScript) — Ogmios: withdraw: `guard: the guardian may only tighten the mandate` |
| owner proposes cap 50 ADA (loosen) | settled `75954d2eb99417b3…` |
| I11 40 ADA while a 50 ADA cap is only pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| guardian proposes cap 10 ADA (tighten) | settled `d2468bf8ff0f4205…` |
| I11 12 ADA while a 10 ADA cap is pending | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| A3 owner applies before next_apply | refused at evaluation — SPEND: (no trace: library validator) |
| A3 early apply, submitted unevaluated | refused by the node (phase 2: True; failing: SpendingScript) — Ogmios: spend: (no trace) |
| A3 guardian applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent applies | refused at evaluation — SPEND: (no trace: library validator) |
| A3 agent closes Mandate Settings | refused at evaluation — SPEND: (no trace: library validator) |
| A3 guardian closes Mandate Settings | refused at evaluation — SPEND: (no trace: library validator) |
| owner applies cap 10 ADA | settled `407c6f6495ba9199…` |
| 12 ADA after the tighten | refused at evaluation — REWARD: `mandate: payment exceeds the per-payment cap` |
| PASS 8 ADA under the tightened cap | settled `2a5d1e9fa5ebdc71…` |
| guardian proposes expires_at = now (freeze) | settled `7ab142b80668b4eb…` |
| 5 ADA after the freeze proposal | refused at evaluation — REWARD: `mandate: mandate expired` |
| A11 guardian re-proposes the old expiry over its freeze | refused at evaluation — REWARD: `guard: the guardian may only tighten the mandate` |
| owner overwrites the freeze (current policy, cap + 1 lovelace) | settled `5391c0372fa64a18…` |
| PASS 8 ADA after the owner lifted the freeze | settled `8cf1c411cb542372…` |
