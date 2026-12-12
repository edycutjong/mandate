# Mandate: a governed spending rule for a Smart Wallet

An agent key spends from a ContractsLibrary Smart Wallet, but only inside a
mandate: a per-payment cap, a recipient allow-list and an expiry that live in a
Settings UTxO, changed only by a proposal and an owner apply. One custom
delegated spender, `settings_bound_limit`, reads that policy on every spend; a
second custom script, `tighten_guard`, is the Settings `propose_auth` and lets
the guardian only tighten it. The stock spender rules hold such limits as script parameters (fixed at
registration); this one reads them from governed state.

Pre-existing pieces used as-is: the Smart Wallet core, the Settings validators
(`settings` for the wallet config, `settings_typed` for the mandate), and the
`withdrawal` helpers (`reference_publish`, `reference_withdraw`) from
`contracts-library-aiken` v0.1.0. New: `on-chain/lib/mandate_settings.ak`,
`on-chain/lib/mandate_rule.ak`, `on-chain/validators/settings_bound_limit.ak`,
`on-chain/lib/tighten_guard_check.ak`, `on-chain/validators/tighten_guard.ak`
and their tests.

## Actors

| Actor | Key role | Can |
|---|---|---|
| Owner | wallet `admin`; Settings `apply_auth`; approves any proposal through `tighten_guard` | propose any policy; apply a pending policy after the delay; close Settings; update or close the wallet |
| Guardian | approves through `tighten_guard` (the Settings `propose_auth`) | propose a policy no looser than the one in force (I10); a tightening binds at once (I11) |
| Agent | the wallet's M-of-N floor (1-of-1) | pay from the wallet, inside the effective policy |
| Payees | allow-listed key addresses | receive |

## Assets

- **Smart Wallet UTxO**: at `Script(wallet_hash)`, carries the wallet NFT
  `(wallet_hash, wallet_token_name)`; its `WalletDatum.spenders` lists
  `settings_bound_limit` with the canonical marker `0`, and its `depositors`
  lists the library's stock `asset_deposit_allow_list` with an empty list, so a
  deposit may add ADA but never a native asset (see `docs/INVARIANTS.md`,
  "Vulnerability classes": without it anyone could stuff the wallet with tokens
  until the core's Spend check no longer fits a transaction; measured with
  `aiken check` at 100 tokens).
- **Mandate Settings UTxO**: at `Script(settings_policy)`, carries the NFT
  `(settings_policy, settings_token_name)`; inline `SettingsDatum`:

```
SettingsDatum { current: MandateSettings, next: Option<MandateSettings>, next_apply: Option<Int> }
MandateSettings { policy: MandatePolicy }          -- Constr(0, [_]), as settings_typed requires
MandatePolicy {
  max_lovelace_per_payment: Int,                   -- I3
  allowed_recipients: List<Address>,               -- I4, 1..=8 key addresses (I2)
  expires_at: Int,                                 -- I7, POSIX ms
}
```

## Validator `settings_bound_limit`

Parameters: `wallet: Credential`, `wallet_token_name`, `settings_policy`,
`settings_token_name`. Redeemer: unused.

- `publish`: `RegisterCredential` of its own credential with the wallet
  output's `spenders` entry equal to the marker `0`; `UnregisterCredential`
  only when it leaves the wallet in the same transaction (library
  `reference_publish`). Any other certificate fails.
- `withdraw` (withdraw-0, run by the wallet core on every `Spend`): its own
  marker is unchanged on both wallet legs (library `reference_withdraw`) and
  `mandate_rule.approve` holds.
- Any other purpose fails.

## Validator `tighten_guard` (I10)

Parameters: `guardian`, `owner` (key hashes), `settings_token_name`; never the
Settings policy id, which embeds this script's hash through `propose_auth`.
Redeemer: unused.

- `publish`: `RegisterCredential` only (the ledger runs it for this script's
  own credential); any other certificate fails.
- `withdraw`: approves when the owner signed; otherwise the guardian must sign
  and, for EVERY spent input that is self-consistent Settings (at `Script(p)`,
  holding `(p, settings_token_name)`), the continuation (the output carrying
  the same NFT) must exist and carry a pending `next` that passes I2 and is no
  looser than the policy in force on the input: cap not higher, allow-list a
  subset, expiry not later. The policy in force is the stricter of `current`
  and a valid pending `next` (I11), so a guardian key cannot overwrite its own
  pending freeze. Checking every Settings input means a decoy Settings in the
  same transaction cannot launder a loosening of the real one.
- Any other purpose fails.

## Invariants

The rule rejects a spend with the first violated invariant as its trace
(`mandate_rule.message`).

| # | Invariant | Trace on violation |
|---|---|---|
| I1 | The policy is read only from a **reference input** holding the Settings NFT (`has_nft_strict`: exactly one unit, and no other native asset at all) at `Script(settings_policy)`. On stock Settings the NFT cannot sit elsewhere, so the address check is defence in depth. | `no Mandate Settings reference input` / `Settings NFT outside the Settings address` / `Settings datum unreadable` |
| I2 | Fail closed on schema: `current` (and a pending `next`) decode as `MandateSettings`; cap > 0; 1 to 8 allow-listed addresses, each with a key payment credential (a payout to a script address under a wrong datum would be stranded). | `Settings policy malformed or out of bounds` |
| I3 | Net lovelace leaving the wallet (Σ wallet inputs − Σ wallet outputs, over every wallet UTxO of the tx) is `<=` the cap. Inclusive on purpose. A wallet UTxO = at the wallet credential **and** carrying the wallet NFT. | `payment exceeds the per-payment cap` |
| I4 | Recipient conservation: Σ lovelace of outputs not at an allow-listed full address and not a wallet UTxO, plus the fee, `<=` Σ lovelace of the tx's inputs at **key** addresses (their owners must sign, so a compromised agent brings only its own). With I5 and the ledger's balance, allow-listed addresses receive at least what the wallet loses plus everything any script input releases, so two rules (a second wallet at another script hash, any unlockable script) can never share one payment. Reference inputs (no signature needed) and reward withdrawals never count as the agent's funds. | `wallet funds reach a non-allow-listed address` |
| I5 | No other value leaves: the wallet's non-ADA assets are equal on both legs; no proposal procedures, treasury donation or deposit-taking certificate (library `no_hidden_outflows`). | `value leaves outside the outputs` / `native assets may not move` |
| I6 | Every input at the wallet credential carries the wallet NFT, so a second wallet or an NFT-less decoy cannot share one run of the rule (double satisfaction). | `wallet-address input without the wallet NFT` |
| I7 | The validity range has a finite upper bound and the latest time it permits is `<= expires_at` (inclusive bound `t <= expires_at`; exclusive `t - 1 <= expires_at`). | `validity range has no upper bound` / `mandate expired` |
| I8 | Stateless registration: the rule's own `spenders` entry is the marker `0` at registration and unchanged on every spend. | fails inside the library (no Mandate trace) |
| I9 | Governed change: only a `Propose` authorised by `propose_auth` then an owner `Apply` after the delay changes the policy (stock Settings validator). | fails inside the library (no Mandate trace) |
| I10 | Tighten-only guardian: `propose_auth = Script(tighten_guard)`; a guardian-signed proposal is no looser than the policy in force and passes I2; a malformed pending proposal can only be replaced by the owner; the owner may propose anything. | `guard: the guardian may only tighten the mandate` / `guard: proposed policy malformed or out of bounds` / `guard: only the owner may replace a malformed pending proposal` / `guard: the guardian may not close Settings` / `guard: neither the owner nor the guardian signed` |
| I11 | Ratchet: the effective policy is the stricter of `current` and a pending `next` (cap = min, allow-list = intersection, expiry = min). A tightening binds as soon as it is proposed; a loosening waits for the owner's apply. A pending `next` that fails I2 stops every spend. | as I2-I7 |

## Transactions

- **Agent payment**: wallet UTxO in (Smart Wallet `Spend`, agent signs), the
  rule as withdraw-0, Mandate Settings as a reference input, a finite validity
  range; outputs: payee(s), wallet continuation, the agent's change funded by
  the agent's own inputs (the agent pays the fee).
- **Propose** (guardian or owner, `tighten_guard` invoked as withdraw-0 with
  the proposer's signature) / **Apply** (owner, after `next_apply`): stock
  Settings spends of the Mandate Settings UTxO.
- **Freeze**: a guardian proposal with `expires_at` at or before now; by I11 it
  stops every agent spend from the next block, with no apply needed. The
  guardian cannot undo it (I10); the owner lifts it at once by overwriting it
  with an owner proposal that differs from `current` (e.g. the current policy
  with cap + 1 lovelace): the policy in force is then `current` again.

## Limits

- The owner is the wallet admin and can replace the spender set or close the
  wallet; the threat model is a compromised agent (or guardian), not owner.
- The cap is per transaction, not cumulative: a compromised agent can repeat
  capped payments, but only to allow-listed payees. The response is a freeze. For a cumulative bound, list the
  library's stock `lovelace_spending_period_limit` as a second spender: both
  must approve every spend (tested in Aiken and on a devnet, `docs/INVARIANTS.md`
  "Stacking with the library's period limit"); the demo wallet does not. Until
  the scripts are published as reference scripts, a stacked wallet's mint does
  not fit with the deposit guard (18,824 B > 16,384 B), so a stacked wallet is
  minted without it (`depositGuard: false`, explicit) and anyone can stuff it
  with tokens until a spend no longer fits a transaction (`docs/INVARIANTS.md`,
  "Token security"): the stacked composition is tested, not yet deployable.
- A rogue guardian can still freeze spending (a past expiry or a smaller
  allow-list binds at once under I11): liveness, never theft. It cannot loosen,
  cannot propose a malformed policy and cannot undo a freeze (I10), and cannot
  close Settings (close needs `apply_auth`, the owner key: I9). The owner
  overrides a freeze by proposing over it; spending resumes once that proposal
  is no stricter than `current` (I11 binds the stricter of the two at once).
- A rogue guardian can also veto: it can overwrite an owner's pending
  loosening with a tightening before the owner applies it, and re-freeze after
  every owner overwrite. That too is liveness only. The exit is a guardian
  rotation: a new Mandate Settings whose guard names a new guardian key, and
  the owner's wallet `UpdatePermissions` to a rule bound to that Settings.
- The owner can propose and apply any policy (it is the party the mandate
  protects); a malformed owner proposal stops spending until the owner
  overwrites it, and only the owner can replace it.
- An empty intersection of `current` and a pending allow-list is a freeze, not
  an error: no lovelace can leave.
- The wallet continuation's full address (incl. stake credential) is pinned by
  the Smart Wallet core (`validate_spend_continuation`), not re-checked here;
  the rule identifies wallet UTxOs by payment credential plus NFT.
- The agent's change must come from inputs at key addresses (a script-held
  agent float is not counted).
- ADA only in v1; one agent key, one guardian.
- `contracts-library-aiken` is a v0.1.0 preview and unaudited; so is this rule.
