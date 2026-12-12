# Deployments

Cardano **preprod** (testnet). Deployed 2026-12-12T12:32:29.392Z by `just deploy-preprod` (off-chain/src/demo/deploy.ts);
the machine-readable record, with every script parameter, is `off-chain/deployments/preprod.json`.

## Scripts and tokens

| What | Hash / address | Explorer |
|---|---|---|
| Mandate Smart Wallet (contracts-library `smart_wallet`) script hash | `5c36c1f44ecfcad53047d2a8e43ba2d802bfdaebd9367eff18258c78` | |
| Mandate Smart Wallet address | `addr_test1wpwrds05fm8u44fsglf23epm5tvq9076a0vnvlhlrqjcc7q4qvayn` | [view](https://preprod.cardanoscan.io/address/addr_test1wpwrds05fm8u44fsglf23epm5tvq9076a0vnvlhlrqjcc7q4qvayn) |
| Wallet NFT asset name | `a0aa662f7b9f1a7621e7c52641286eeaab66bea48661ad9f3b49dc42e7a2ed54` | |
| `settings_bound_limit` rule script hash (withdraw-0 spender) | `242da95a4f4d5992186e3489897d1133eb37cb7c080e76dbf41ca710` | |
| Mandate Settings (`settings_typed`) policy id = script hash | `442adb08abf957e88cbe44b454b45b4857c323b072c3c7f0d0f36c1c` | [view](https://preprod.cardanoscan.io/tokenPolicy/442adb08abf957e88cbe44b454b45b4857c323b072c3c7f0d0f36c1c) |
| Mandate Settings address | `addr_test1wpzz4kcg40u406yvheztg495tdy90serkpev83ls6rekc8qh2s9ky` | [view](https://preprod.cardanoscan.io/address/addr_test1wpzz4kcg40u406yvheztg495tdy90serkpev83ls6rekc8qh2s9ky) |
| Settings #1 wallet config (`settings`) policy id | `5e129f61bca2bd05fca64ed6315b25a15d1658ae23e6ebea47d601aa` | [view](https://preprod.cardanoscan.io/tokenPolicy/5e129f61bca2bd05fca64ed6315b25a15d1658ae23e6ebea47d601aa) |
| Settings #1 address | `addr_test1wp0p98mphj3t6p0u5e8dvv2myks469jc4c37d6l2gltqr2s0r69t3` | [view](https://preprod.cardanoscan.io/address/addr_test1wp0p98mphj3t6p0u5e8dvv2myks469jc4c37d6l2gltqr2s0r69t3) |
| `tighten_guard` script hash (Mandate Settings `propose_auth`) | `445484aaa244a7a7ca7e587aa512edb2a405d2797f79bdc27eabcb95` | |
| Settings NFT asset name (both instances) | `73657474696e6773` | |

## Initial mandate

- cap: 25 ADA per payment
- allow-list: the merchant `addr_test1qq6k7q8qd4r5nkey6hdkex2cljvk33lff5pksnnkmfsr8eajdsmek2ddrfan7l5a4mhvzyhwquuxdzcdfk5mfp3t8wlq5wmsw7`
- expires: 2027-01-11T12:31:25.000Z
- apply delay: 60 s (a demo parameter; a production mandate would use hours)

## Roles (addresses only; keys never leave the owner's machine)

| Role | Address |
|---|---|
| owner | `addr_test1qznka80k4n05swmkm3mtska5qjyjadz72w0ppxcw9pcmadtmrye8qw7c8g3hvq9d6muj9tz9g5ggk245nzf35pc90was48r7s9` |
| guardian | `addr_test1qzem6y606et3hcl2evsgzvg2hrt9uymdtl5lkzv6mx9yxvmthc5nvk5wx47jjpsd3gtu4yc287a9mqjd4xpfvaqvtwjqecmsge` |
| agent | `addr_test1qp6ux6xe4ugr4arjhha4ayh80qekzukeasy63gr7zzr2v7k9gnywlx0gg09hfd5j0kcnfcf5njfmnn2g0s5scdw2f4rqsgzvnf` |
| merchant | `addr_test1qq6k7q8qd4r5nkey6hdkex2cljvk33lff5pksnnkmfsr8eajdsmek2ddrfan7l5a4mhvzyhwquuxdzcdfk5mfp3t8wlq5wmsw7` |
| attacker | `addr_test1qzwdxj5uwtgxm8qp6ejwjgucr8ke9swuzx820r2ssndrhfk9h4v78uwhxjuq34m46a2tnjcmen9sazvf60y7vtnwgpest9qyxf` |

## Deployment transactions

| # | Step | Transaction |
|---|---|---|
| 1 | fund owner, guardian, agent from the deployer | [`649ef14083e3c389…`](https://preprod.cardanoscan.io/transaction/649ef14083e3c389047d189836265847fa461a9b6cdbc3f3001c18ae6329ab1a) |
| 2 | launch Settings #1 (wallet config: agent, threshold 1) | [`b3cd6eb0f5d1088f…`](https://preprod.cardanoscan.io/transaction/b3cd6eb0f5d1088f6e662635fef7732111005e8306c447d4e8ff55339f0fe031) |
| 3 | register the tighten_guard stake credential | [`2b172fb7f9f019af…`](https://preprod.cardanoscan.io/transaction/2b172fb7f9f019af3141b0e5aaa4e91f69812381254158f8a0746085547d2bdf) |
| 4 | launch Mandate Settings (cap 25 ADA, merchant only, propose_auth = tighten_guard) | [`646bda80c6377bdf…`](https://preprod.cardanoscan.io/transaction/646bda80c6377bdf0d937f7c5f01ee7a29d7b4e7c52e76c73d30afcd83f1d55e) |
| 5 | mint the Smart Wallet (spenders = {settings_bound_limit}, depositors = {asset_deposit_allow_list []}, both registered) | [`5968847fd7ea3450…`](https://preprod.cardanoscan.io/transaction/5968847fd7ea3450c2c2610d7ae0a2919f15235029155fe16e8cc68a70c5ad46) |
| 6 | deposit 100 ADA into the wallet | [`99df849fc0265f4f…`](https://preprod.cardanoscan.io/transaction/99df849fc0265f4f29893ca34eb0668864d81233cf7dbb653414837b05a6e657) |
