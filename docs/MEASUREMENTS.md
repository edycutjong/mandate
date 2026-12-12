# Measurements

From `just demo --preprod` on **preprod**, 2026-12-12T12:32:35.717Z.
Every number is read from the signed transaction bytes the run submitted (`off-chain/src/demo/scenario.ts` `txCost`).

## Script sizes (parameters applied; flat-encoded program bytes)

| Script | Bytes |
|---|---|
| `settings_bound_limit` | 6,723 |
| `tighten_guard` | 3,381 |
| `smart_wallet` | 5,950 |
| `settings_typed` | 2,697 |
| `settings` | 2,634 |

## Submitted transactions

Execution units per redeemer; the share is of the per-transaction limits read from preprod's protocol parameters (epoch 331): 17,500,000 memory, 10,000,000,000 steps.

| Step | Transaction | Fee | Size | Redeemers: memory / steps |
|---|---|---|---|---|
| 1 | INV-1042: pay 12 ADA to merchant | 0.857265 ADA | 13,536 B | spend #1: 495,775 / 164,168,402<br>withdraw #0: 792,779 / 278,961,477<br>total 7.4% mem, 4.4% steps |
| 5 | the guardian proposes cap 10 ADA (binds now, I11) | 0.504693 ADA | 6,937 B | spend #0: 134,309 / 55,152,759<br>withdraw #0: 400,510 / 128,270,125<br>total 3.1% mem, 1.8% steps |
| 8 | the owner applies cap 10 ADA | 0.314288 ADA | 3,380 B | spend #0: 118,606 / 46,368,658<br>total 0.7% mem, 0.5% steps |
| 9 | INV-1046: pay 5 ADA to merchant | 0.856314 ADA | 13,536 B | spend #0: 491,881 / 161,590,925<br>withdraw #0: 787,188 / 275,938,616<br>total 7.3% mem, 4.4% steps |
