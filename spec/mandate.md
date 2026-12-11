# Mandate: a governed spending rule for a Smart Wallet

An agent key spends from a ContractsLibrary Smart Wallet, but only inside a
mandate: a per-payment cap, a recipient allow-list and an expiry that live in a
Settings UTxO, changed only by a guardian proposal and an owner apply. One
custom delegated spender, `settings_bound_limit`, reads that policy on every
spend. The stock spender rules hold such limits as script parameters (fixed at
registration); this one reads them from governed state.

Pre-existing pieces used as-is: the Smart Wallet core, the Settings validators
(`settings` for the wallet config, `settings_typed` for the mandate), and the
`withdrawal` helpers (`reference_publish`, `reference_withdraw`) from
`contracts-library-aiken` v0.1.0. New: `on-chain/lib/mandate_settings.ak`,
`on-chain/lib/mandate_rule.ak`, `on-chain/validators/settings_bound_limit.ak`
and their tests.

## Actors

| Actor | Key role | Can |
|---|---|---|
| Owner | wallet `admin`; Settings `apply_auth` | apply a pending policy after the delay; close Settings; update or close the wallet |
| Guardian | Settings `propose_auth` | propose a new policy (a tightening binds at once, see I11) |
| Agent | the wallet's M-of-N floor (1-of-1) | pay from the wallet, inside the effective policy |
| Payees | allow-listed key addresses | receive |

## Assets

- **Smart Wallet UTxO**: at `Script(wallet_hash)`, carries the wallet NFT
  `(wallet_hash, wallet_token_name)`; its `WalletDatum.spenders` lists
  `settings_bound_limit` with the canonical marker `0`.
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

## Invariants

The rule rejects a spend with the first violated invariant as its trace
(`mandate_rule.message`).

| # | Invariant | Trace on violation |
|---|---|---|
| I1 | The policy is read only from a **reference input** holding the Settings NFT (exactly one, nothing else under that policy) at `Script(settings_policy)`. On stock Settings the NFT cannot sit elsewhere, so the address check is defence in depth. | `no Mandate Settings reference input` / `Settings NFT outside the Settings address` / `Settings datum unreadable` |
| I2 | Fail closed on schema: `current` (and a pending `next`) decode as `MandateSettings`; cap > 0; 1 to 8 allow-listed addresses, each with a key payment credential (a payout to a script address under a wrong datum would be stranded). | `Settings policy malformed or out of bounds` |
| I3 | Net lovelace leaving the wallet (Σ wallet inputs − Σ wallet outputs, over every wallet UTxO of the tx) is `<=` the cap. Inclusive on purpose. A wallet UTxO = at the wallet credential **and** carrying the wallet NFT. | `payment exceeds the per-payment cap` |
| I4 | Recipient conservation: Σ lovelace of outputs not at an allow-listed full address and not a wallet UTxO, plus the fee, `<=` Σ lovelace of the tx's inputs at **key** addresses (their owners must sign, so a compromised agent brings only its own). With I5 and the ledger's balance, allow-listed addresses receive at least what the wallet loses plus everything any script input releases, so two rules (a second wallet at another script hash, any unlockable script) can never share one payment. Reference inputs (no signature needed) and reward withdrawals never count as the agent's funds. | `wallet funds reach a non-allow-listed address` |
| I5 | No other value leaves: the wallet's non-ADA assets are equal on both legs; no proposal procedures, treasury donation or deposit-taking certificate (library `no_hidden_outflows`). | `value leaves outside the outputs` / `native assets may not move` |
| I6 | Every input at the wallet credential carries the wallet NFT, so a second wallet or an NFT-less decoy cannot share one run of the rule (double satisfaction). | `wallet-address input without the wallet NFT` |
| I7 | The validity range has a finite upper bound and the latest time it permits is `<= expires_at` (inclusive bound `t <= expires_at`; exclusive `t - 1 <= expires_at`). | `validity range has no upper bound` / `mandate expired` |
| I8 | Stateless registration: the rule's own `spenders` entry is the marker `0` at registration and unchanged on every spend. | fails inside the library (no Mandate trace) |
| I9 | Governed change: only a guardian `Propose` then an owner `Apply` after the delay changes the policy (stock Settings validator). | fails inside the library (no Mandate trace) |
| I11 | Ratchet: the effective policy is the stricter of `current` and a pending `next` (cap = min, allow-list = intersection, expiry = min). A tightening binds as soon as it is proposed; a loosening waits for the owner's apply. A pending `next` that fails I2 stops every spend. | as I2-I7 |

## Transactions

- **Agent payment**: wallet UTxO in (Smart Wallet `Spend`, agent signs), the
  rule as withdraw-0, Mandate Settings as a reference input, a finite validity
  range; outputs: payee(s), wallet continuation, the agent's change funded by
  the agent's own inputs (the agent pays the fee).
- **Propose** (guardian) / **Apply** (owner, after `next_apply`): stock
  Settings spends of the Mandate Settings UTxO.
- **Freeze**: a guardian proposal with `expires_at` at or before now; by I11 it
  stops every agent spend from the next block, with no apply needed.

## Limits

- The owner is the wallet admin and can replace the spender set or close the
  wallet; the threat model is a compromised agent (or guardian), not owner.
- The cap is per transaction, not cumulative: a compromised agent can repeat
  capped payments, but only to allow-listed payees. The response is a freeze.
- Tighten-only proposals are not enforced on-chain: `settings_typed` checks the
  shape of a proposed value only. With I11 a loosening never binds before the
  owner applies it, and a malformed proposal stops spending (liveness, never
  theft).
- A rogue guardian can freeze spending (a past expiry, a disjoint allow-list,
  or a malformed proposal binds at once under I11, and `settings_typed` checks
  only a value's shape). Liveness, never theft. Nothing clears a pending
  proposal except applying it; recovery is a new Mandate Settings plus a wallet
  `UpdatePermissions` (owner) to a rule instance bound to it.
- An empty intersection of `current` and a pending allow-list is a freeze, not
  an error: no lovelace can leave.
- The wallet continuation's full address (incl. stake credential) is pinned by
  the Smart Wallet core (`validate_spend_continuation`), not re-checked here;
  the rule identifies wallet UTxOs by payment credential plus NFT.
- The agent's change must come from inputs at key addresses (a script-held
  agent float is not counted).
- ADA only in v1; one agent key, one guardian.
- `contracts-library-aiken` is a v0.1.0 preview and unaudited; so is this rule.
