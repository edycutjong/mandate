# Day-0 feasibility log

Before building Mandate we checked, on the unmodified `cardano-init` scaffold and then on
the first version of our rule, that every load-bearing assumption holds. Each check had
a time cap; a failure would have stopped the project. All six passed on
**2026-12-12 (WIB, UTC+7)**. Command output below is copied from the runs; the
devnet transaction hashes are from an ephemeral Yaci DevKit chain and do not exist on
any public network.

| # | Check | Result | Evidence |
|---|---|---|---|
| 1 | Toolchain: `cardano-init doctor`, `just build`, `just test` incl. the Yaci devnet e2e | PASS | §1 |
| 2 | Our own withdraw-0 rule runs as a Smart Wallet spender, then gates on the Settings NFT | PASS | §2 |
| 3 | Settings carries our own record; the rule parses it; propose → apply changes it | PASS | §3 |
| 4 | A violating spend is rejected at script evaluation, with the reason asserted | PASS | §4 |
| 5 | Preprod plumbing: Koios keyless tip, role keys outside the repo | PASS (keys unfunded) | §5 |
| 6 | Integrity: no keys in the repo, runtime-built fixtures | PASS | §6 |

## 1. Toolchain

```
$ npx cardano-init@0.6.1 doctor
  │  tooling     aiken, just, node, yaci-devkit    │
  ✔  On-chain:   Aiken
  ✔  Off-chain:  MeshJS
  ✔  Devnet:     Yaci DevKit
   DEPS OK   all required dependencies present
```

Versions: aiken v1.1.24+bacbeb3, just 1.59.0, node v22.22.0, yaci-devkit 0.12 (npm).
Pinned libraries (committed lockfiles `on-chain/aiken.lock`, `off-chain/package-lock.json`):

| Library | Version | Pinned in |
|---|---|---|
| `input-output-hk/contracts-library-aiken` | v0.1.0 | `on-chain/aiken.toml`, `on-chain/aiken.lock` |
| `aiken-lang/stdlib` | v4.0.0 | `on-chain/aiken.toml` |
| `@contracts-library/meshjs` | 0.2.0 | `off-chain/package.json` (exact) |
| `@meshsdk/core` | 2.0.1 | `off-chain/package.json` (exact) |

Unmodified scaffold, `CARDANO_INIT_REQUIRE_DEVNET=1 just test` (so a missing devnet fails
instead of skipping): Aiken `7 checks, 0 errors`; off-chain `Tests 9 passed | 1 skipped`
without a devnet, then against the ephemeral devnet `Tests 10 passed (10)`; the scaffold's
gift-card e2e took 378.6 s; `✓ All tests passed`, 7 min 51 s wall clock.

Same command at the end of Day-0, with the Mandate rule and its devnet e2e added:

```
      Summary 18 checks, 0 errors, 0 warnings
 ✓ src/mandate.integration.test.ts (1 test) 54820ms
 ✓ src/contract.integration.test.ts (1 test) 378508ms
 ✓ src/contract.test.ts (3 tests) 60ms
 ✓ src/settings.test.ts (6 tests) 45ms
 Test Files  4 passed (4)
      Tests  11 passed (11)
  ✓  All tests passed
CARDANO_INIT_REQUIRE_DEVNET=1 just test  ... 7:53.88 total
```

The two devnet suites share the devnet faucet, so `off-chain/vitest.config.ts` runs test
files one at a time (`fileParallelism: false`).

## 2. A custom rule invoked by the Smart Wallet

`on-chain/validators/settings_bound_limit.ak` is a delegated withdraw-0 script built on
the library's `withdrawal.reference_publish` / `withdrawal.reference_withdraw` (the
same shape as the library's stock `lovelace_spending_limit`). Off-chain
(`off-chain/src/mandate.ts`) composes only library parts:

| Step | Library part |
|---|---|
| wallet-config Settings (members = [agent key], threshold 1) | `launchParts` + `settingsScript` (reference `settings` validator) |
| Mandate Settings (our policy record) | `launchParts` + `settingsTypedScript` (`settings_typed`) |
| wallet with `spenders = { settings_bound_limit }` | `smartWalletScript`, `walletMintParts` (registers the rule's stake credential) |
| fund the wallet | `walletDepositParts` |
| the agent's payment | `walletSpendParts` (invokes the rule as withdraw-0) + `referenceInput` (Mandate Settings) |

**Step A, rule always approves** (commit `69b80bf`): the agent's 12 ADA payment settled on
the devnet in tx `7a43e7…f5ba`. The node's indexer lists two redeemers for it: the
wallet's `spend` and a `reward` (withdraw-0) redeemer whose script hash is the rule's
(`bbdcd78f…`), with a 0-lovelace withdrawal from the rule's stake address. As a control,
the same rule also accepted a spend with no Mandate Settings reference input: nothing
but the rule decides that.

**Step B, rule requires the Settings NFT** (commit `d4024ab`): the rule looks up the
reference input holding the Mandate Settings NFT (`settings_policy`, `settings_token_name`
are rule parameters) and requires it to sit at the Settings validator's own address.
The same no-reference spend is now rejected (§4).

## 3. Settings carries our own fields

`settings_typed` admits exactly `Constr(0, [_])` (`settings/typed.ak` in the library),
so the policy is wrapped in a single-field record (`on-chain/lib/mandate_settings.ak`):

```aiken
pub type MandatePolicy {
  max_lovelace_per_payment: Int,
  allowed_recipients: List<Address>,
  expires_at: Int,
}
pub type MandateSettings { policy: MandatePolicy }
```

Validator parameters, in order, as the MeshJS package applies them:

| Script | MeshJS builder | Parameters |
|---|---|---|
| `settings` (reference; wallet config) | `settingsScript` | `seed_utxo`, `propose_auth`, `apply_auth`, `apply_delay`, `settings_token_name` |
| `settings_typed` (Mandate policy) | `settingsTypedScript` | same five |
| `smart_wallet` | `smartWalletScript` | `seed_utxo`, `settings_policy`, `settings_token_name`, `wallet_token_name`, `admin` |
| `settings_bound_limit` (ours) | `mandateRuleScript` | `wallet`, `wallet_token_name`, `settings_policy`, `settings_token_name` |

`propose_auth` is a parameter of the Settings script, so it is part of the Settings
policy id: changing who may propose means launching a new Settings instance.

The wallet-config instance uses the reference `settings` validator because the library's
`WalletConfig { members, threshold }` has two fields, which `settings_typed` rejects.

Devnet run (from `off-chain/src/mandate.integration.test.ts`):

```
[mandate e2e +13.8s] Settings #2 (Mandate policy, settings_typed) launched 4debaf9c…241f
[mandate e2e +13.8s] Settings #2 datum round-trips {"maxLovelacePerPayment":"25000000","recipientKeyHashes":["34c67aca…30f0"],"expiresAt":"1798232690181"}
[mandate e2e +22.5s] guardian proposed cap 10 ADA 370551f8…61f1
[mandate e2e +53.7s] owner applied; Settings #2 current cap = 10000000 lovelace (6e52b108…f8a5)
```

The guardian key is the Mandate Settings `propose_auth`, the owner key its `apply_auth`;
the guardian signs the proposal, the owner signs the apply.

> Superseded after Day 0: Mandate Settings' `propose_auth` is now
> `Script(tighten_guard)` (I10 in [`spec/mandate.md`](../spec/mandate.md)), so the owner can
> propose too and a guardian proposal must tighten. `apply_auth` is still the owner key.

## 4. Rejection is assertable

The rule's checks live in `on-chain/lib/mandate_rule.ak`. `first_violation` returns the
broken invariant (`MissingSettings`, `SettingsNotAuthentic`, `OverCap`) or `None`; the
validator fails with that reason as its trace. Scripts are compiled with
`aiken build --trace-level verbose` (`on-chain/Justfile`) so the reason survives into
the deployed script: 4,781 bytes with traces vs 3,396 bytes silent.

**Aiken** (`on-chain/validators/settings_bound_limit.test.ak`, `aiken check`):

```
pass_within_cap                              pass  mem=522029 cpu=168369363
pass_exact_cap                               pass  mem=522029 cpu=168369363
fail_over_cap                                pass  ['mandate: payment exceeds the per-payment cap']
fail_after_tighten                           pass  ['mandate: payment exceeds the per-payment cap']
fail_without_settings_reference              pass  ['mandate: no Mandate Settings reference input']
fail_lookalike_settings_at_wrong_address     pass  ['mandate: Settings NFT outside the Settings address']
reason_over_cap                              pass
reason_after_tighten                         pass
reason_missing_settings                      pass
reason_settings_not_authentic                pass
reason_none_within_cap                       pass
```

The `reason_*` tests assert the exact `Violation` (e.g.
`violation(spend_tx(merchant(), 40 * ada, [settings_ref(25 * ada)])) == Some(OverCap)`),
so a test cannot pass by failing for the wrong reason. The `fail_*` tests run the whole
validator. Whole project: `18 checks, 0 errors, 0 warnings`.

**Devnet e2e, through MeshJS** (verbatim; the error is MeshJS's `TxBuildError` from its
local script evaluation, which returns the script's trace):

```
[mandate e2e +20.2s] PASS legitimate 12 ADA payment settled 5f59ff1b…db47
[mandate e2e +20.3s] REJECTED spend without the Mandate Settings reference input:
  TxBuildError: withdrawal: script evaluation failed: Reward[0] failed: Error evaluated
  script: 1e9b30e2deabed7299100288260cd1d1e4d10bc0254cd489f8cacde7
  spent budget: { mem: 225654, steps: 74833864 }
  logs:
  mandate: no Mandate Settings reference input
[mandate e2e +20.3s] REJECTED 40 ADA payment over the 25 ADA cap:
  TxBuildError: withdrawal: script evaluation failed: Reward[0] failed: Error evaluated
  script: 1e9b30e2deabed7299100288260cd1d1e4d10bc0254cd489f8cacde7
  spent budget: { mem: 443619, steps: 148545504 }
  logs:
  mandate: payment exceeds the per-payment cap
[mandate e2e +53.7s] REJECTED 12 ADA payment after the tighten:
  ... logs:
  mandate: payment exceeds the per-payment cap
```

The test asserts each trace string (`expect(overCap.scriptLogs).toContain(...)`).

**Devnet e2e, through the node.** Local evaluation is a convenience, not the security
boundary, so the same 40 ADA payment is also built with evaluation switched off (every
redeemer given a fixed budget, `fixedBudgetEvaluator` in `off-chain/src/mandate.ts`),
signed by the agent and submitted straight to the devnet node. The ledger runs the
scripts and refuses it:

```
[mandate e2e +20.4s] LEDGER REJECTED the raw 40 ADA payment (node verdict):
  ["ValidationTagMismatch (IsValid True)",
   "RewardingScript (ScriptCredential 1e9b30e2deabed7299100288260cd1d1e4d10bc0254cd489f8cacde7)",
   "CekError An error has occurred:"]
```

The node names our rule's script hash as the failing script; it does not echo traces,
so the e2e asserts the failing script hash, and the reason comes from the evaluation above.

## 5. Preprod plumbing

`CARDANO_NETWORK=preprod` in the shared `.env`. `off-chain/src/preprod.ts`: Koios
keyless (`https://preprod.koios.rest/api/v1`) by default; Blockfrost only if
`~/.config/blockfrost/preprod.env` sets `BLOCKFROST_PROJECT_ID`. Role keys (deployer,
owner, guardian, agent) are testnet-only mnemonics in `~/.config/cardano/preprod-<role>.env`
(mode 600), never in this repository.

```
$ just -f off-chain/Justfile preprod-check
preprod tip (Koios keyless): epoch 330, slot 141339978, block 5517946
provider: koios
deployer addr_test1qz3fquqvcldtypzw658l7n076a4zhcqj340vl5tn5gwjlnzjyrzez735p48vtw336r0e5d0scs44fhw9hx0m5jq526qq9f9zkf  0 tADA in 0 UTxO(s)
owner    addr_test1qznka80k4n05swmkm3mtska5qjyjadz72w0ppxcw9pcmadtmrye8qw7c8g3hvq9d6muj9tz9g5ggk245nzf35pc90was48r7s9  0 tADA in 0 UTxO(s)
guardian addr_test1qzem6y606et3hcl2evsgzvg2hrt9uymdtl5lkzv6mx9yxvmthc5nvk5wx47jjpsd3gtu4yc287a9mqjd4xpfvaqvtwjqecmsge  0 tADA in 0 UTxO(s)
agent    addr_test1qp6ux6xe4ugr4arjhha4ayh80qekzukeasy63gr7zzr2v7k9gnywlx0gg09hfd5j0kcnfcf5njfmnn2g0s5scdw2f4rqsgzvnf  0 tADA in 0 UTxO(s)
```

The deployer is funded from the public preprod faucet before the preprod deployment.

## 6. Integrity

- No key, mnemonic or provider token is tracked: the root `.env` holds only
  `CARDANO_NETWORK` and blank endpoint slots (`git diff eadc18d -- .env` shows only the
  network line changed); `.env.local` and `off-chain/.env` are gitignored.
- Test fixtures (wallets, addresses, Settings values) are generated at run time on a
  throwaway devnet.
- The scaffold's first commit `eadc18d` is untouched; the scaffold's own files are
  edited only where noted in this log (`.gitignore`, `.env`, `on-chain/Justfile`,
  `off-chain/Justfile`).

## What this settles for the build

- `sum_at_credential` (library `smart_wallet/checks.ak`) is used directly by our rule.
  The library's `get_settings_datum` (`settings/utils.ak`) finds the Settings input by NFT
  only, so the rule uses its own lookup that also checks the Settings address.
- Hand-built `Transaction` fixtures set `fee` and `validity_range` directly on
  `transaction.placeholder`; the scaffold ships no mock-transaction dependency.
- Devnet round trip for the whole flow above (fund, two Settings, mint, deposit, pay,
  four rejections, propose, apply): about 54 s. About 31 s of it is the wait between
  propose and apply: the library's `proposalTiming` sets `next_apply` = the proposal's validity upper bound
  (`DEFAULT_PROPOSE_TTL_MS` = 30 s after `validFrom`) + `apply_delay` (0 on the devnet).
- Open for the next step: the execution cost of a spend with an 8-entry allow-list is
  measured once the allow-list check exists.
