# Mallow technical guide

[Judge walkthrough](../README.md#walkthrough-for-judges) · [Architecture](../README.md#architecture) · [Testnet contracts](#on-testnet) · [Local setup](#how-to-run) · [Limitations](#honest-notes)

This guide covers the Stellar testnet deployment, contract behavior, integration tests and local development. Run commands from the repository root.

## How it works

1. **Get paid.** The till shows a QR code (or the customer taps an NFC sticker) that opens a payment page. The customer pays with a passkey wallet (Face ID / fingerprint / Windows Hello: no app, no seed phrase, no network fee) or any Stellar wallet. A customer whose USDC is on another chain (Base, Ethereum, Arbitrum) can bring it over with Circle CCTP right from the payment page. Each order has its own on-chain record. Payments sent straight to the till by a plain wallet transfer, including to a per-order [muxed contract address](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md) (Protocol 30), are picked up by `sync`.
2. **Earn.** Idle balance above what the merchant wants to keep liquid is supplied to a [Blend](https://blend.capital) lending pool. Withdrawals pull it back automatically.
3. **Get financed.** The Capital vault reads the till's on-chain sales history. A merchant with enough recent sales can draw an advance (demo terms: up to 50% of the last 4 periods' sales, 6% flat fee, within [limits that protect lenders](#protecting-lenders)).
4. **Repay automatically.** While an advance is open, the till sends 10% of **every** incoming payment to the vault until it is repaid. This applies to all money that reaches the till, whichever way it arrived: `withdraw` always runs `sync` first, so the merchant cannot move un-split money out.

### Advance terms (demo defaults, configurable)

| Parameter | Value |
|---|---|
| Limit | 50% of sales over the last 4 periods, capped by vault cash and a max of 5,000 USDC |
| Eligibility | approved by the admin, sales in at least 2 of the last 4 periods, no open advance, not blocked |
| Fee | flat 6% of the principal |
| Repayment | 10% of each incoming payment until principal + fee is repaid |
| Default handling | an advance with no real repayment is flagged after 1 day and written off after 7 |

The vault adds the rules under [Protecting lenders](#protecting-lenders).

A "period" is one week in a real deployment. The demo deployment uses **1-hour periods** so the whole flow can be shown in a day; this is a deploy-time setting (`PERIOD_SECS`), not a code change.

## Contracts

All contracts are Rust / Soroban SDK 30, in [`contracts/`](../contracts).

| Contract | Role |
|---|---|
| [`till`](../contracts/till/src/lib.rs) | One per merchant. `pay` / `pay_tip`, `refund`, `sync`, repayment split, sales history per period, `withdraw`, yield via Blend (`rebalance`, `set_keep_idle`), shop name (`set_name`), `version`. |
| [`capital`](../contracts/capital/src/lib.rs) | The first vault. It is closed to new advances, but still takes repayments from older tills and pays its lenders back. |
| [`vault`](../contracts/vault/src/lib.rs) | LP vault (`deposit`/`withdraw`, shares), underwriting (`terms`, `limit`), `request_advance`, automatic and manual repayment, and [lender protections](#protecting-lenders). |
| [`factory`](../contracts/factory/src/lib.rs) | Deploys one till per merchant and registers it with the vault, so the vault only lends to tills running this code. |
| [`mock_blend`](../contracts/mock_blend/src/lib.rs) | Minimal stand-in for a Blend v2 pool (supply/withdraw), with the exact types of the live pool. Used in tests, and as a labelled fallback on testnet. |
| [`usdc_swap`](../contracts/usdc_swap/src/lib.rs) | **Testnet only.** CCTP mints Circle's test USDC on Stellar, while the Blend testnet pool (and so our tills) use Blend's test USDC. This swaps 1:1 from a reserve, and `pay` / `deposit` swap and pay a till / fund the vault in one call. Not needed on mainnet, where both are the same USDC. |
| [`interfaces`](../contracts/interfaces/src/lib.rs) | Shared types, cross-contract interfaces, and the subset of the Blend v2 pool interface we call. |

**LP accounting:** `total_assets = cash in the vault + outstanding principal`. Repayments are split pro-rata into principal (turns receivable back into cash) and fee (new cash, raises the share price). LPs can withdraw up to the cash on hand.

## Moving from Tillfront to Mallow

Mallow was called Tillfront until December 2026.

- **Addresses.** `mallowpay.vercel.app` is the main site. `stellarhacks-six.vercel.app` keeps working because demo wallets, carts and saved sessions belong to the address where they were made. Don't redirect it.
- **Passkeys.** Each site lists the other in `/.well-known/webauthn`, so supporting browsers can use a passkey from either one. In the passkey step, choose **Use a passkey from …**. Old passkeys get a "Mallow" label the next time they are used, where the browser and password manager support it.
- **Browser storage.** Saved keys move from `tillfront.*` to `mallow.*` when the page loads.
- **Database.** The first production server to start renames the `tillfront_*` tables to `mallow_*` and leaves views under the old names. Preview deployments never move tables. A deployment from before the rename can still manage shops afterwards, but its payment indexer won't start. To roll back past the rename, first run:

  ```sql
  BEGIN;
  DROP VIEW tillfront_commerce, tillfront_checkpoints, tillfront_tills, tillfront_events;
  ALTER TABLE mallow_commerce RENAME TO tillfront_commerce;
  ALTER TABLE mallow_checkpoints RENAME TO tillfront_checkpoints;
  ALTER TABLE mallow_tills RENAME TO tillfront_tills;
  ALTER TABLE mallow_events RENAME TO tillfront_events;
  ALTER INDEX mallow_contract_events RENAME TO tillfront_contract_events;
  COMMIT;
  ```

- **Contracts.** The deployed contracts are unchanged. Their crates keep the old name so this source still builds to the exact `tillWasmHash` in `deployments/testnet.json`.

## Passkeys and sponsored transactions

Merchants, customers and lenders can all sign in with a **passkey**. [Smart Account Kit](https://github.com/kalepail/smart-account-kit) creates a smart-account wallet (a contract account) whose signer is the passkey, so there is no seed phrase. A contract account can't pay network fees, so the app sends its signed calls to our relayer ([`apps/server/src/relay.ts`](../apps/server/src/relay.ts)), which wraps them in a transaction paid by a sponsor account.

With **Remember this browser for 30 days** checked, Mallow reopens the wallet in the same browser profile after verifying it on Stellar. Each successful restore renews the 30-day session for that wallet. Transactions still require passkey approval. Uncheck this option on shared computers, use **Disconnect wallet** to end a session, or visit `/reset` to clear all saved wallets in this browser.

The relayer only sponsors calls to this deployment's contracts (token, vault, factory, tills checked by their on-chain code hash, the testnet USDC swap and Circle's CCTP forwarder) and the creation of smart-account wallets; anything else is refused. It is rate-limited per IP.

## Protecting lenders

The first vault trusted a till's sales. Someone could pay their own till, withdraw the money and pay it in again until the sales look good enough to borrow against. [`contracts/vault`](../contracts/vault/src/lib.rs) closes that gap and limits what any one bad advance can cost. It has been the live vault since 28 December 2026.

| Rule | Setting | Why |
|---|---|---|
| Approval | The admin approves each shop once (`review`) | Sales can be faked and new wallets are free, so neither proves a shop is real. |
| Growing limit | First advance up to 50 USDC, then up to twice the largest one repaid on time | A shop has to repay before it can owe more. Advances repaid within one period don't count. |
| One shop's share | 5% of the vault | One loss stays small. |
| Total lent | 70% of the vault | Lenders can still cash out. Setting it to 0 stops new advances. |
| Safety reserve | 20% of each fee, until the reserve holds 10% of the vault | It pays for losses before lenders do. Anyone can add to it with `add_reserve`. Nobody can withdraw it. |
| Late | 1 day without repaying at least 1% of the debt | Anyone can call `flag_late`. The unpaid part leaves the share price at once, so lenders who leave early don't dodge the loss. |
| Written off | 7 days without repaying at least 1% of the debt | Anyone can call `write_off`. The shop is blocked but still owes, and its till keeps sending 10% of each sale. |

The sales rules, the 6% fee and the 5,000 USDC cap stay the same. The late times suit hourly test periods. With weekly periods they would be weeks. The [keeper](../apps/keeper/src/index.ts) calls `flag_late` and `write_off` when they are due. The hosted app has no keeper, so its API does it instead ([`late.ts`](../apps/server/src/late.ts)), when someone opens **My money** and at least once a day.

These rules reduce losses. They don't rule them out: advances have no collateral, an approved shop can still stop selling through its till, and approval is a person's judgement. The admin can also change the settings.

**Checking shops.** The admin approves shops from a terminal:

```bash
npm run shops                          # every shop, and where it stands
npm run shops -- approve C…            # needs the admin key of the deployment
```

To approve shops of your own, deploy a copy with `VAULT=protected YIELD=blend ./scripts/deploy.sh` and run it with `DEPLOYMENT="$PWD/deployments/testnet-protected.json" npm run demo`. Set `API_URL` to the address of that API when you run `npm run shops`.

**Seen on testnet.** We ran the whole cycle on a [trial copy](../deployments/testnet-protected-trial-2026-12-28.json) with 1-minute periods, 2 minutes to late and 4 to written off.

| What | Transaction |
|---|---|
| A shop was approved | [`c2df655b…`](https://stellar.expert/explorer/testnet/tx/c2df655b49cff797bdada9b943116924bc001604b328074801509600784b0383) |
| It borrowed 50 USDC, its first limit | [`59849327…`](https://stellar.expert/explorer/testnet/tx/598493275af0b5db1ceb39057f9da3771763a5e970692677233c84569f2b74df) |
| One 600 USDC sale repaid it, and its limit rose to 100 USDC | [`f23ddc70…`](https://stellar.expert/explorer/testnet/tx/f23ddc70cb78153e75c6fa91ee60c4e96b27f412073b0068db5522b0f360b45d) |
| The keeper flagged another shop that had stopped repaying | [`ab0b6f89…`](https://stellar.expert/explorer/testnet/tx/ab0b6f89dd35d03c3633afc0ace14d876a1b2d6552cf4c1c21afcba9fd1a56f4) |
| It was written off: the reserve paid 20.60 USDC and lenders lost 29.40 | [`21ea6440…`](https://stellar.expert/explorer/testnet/tx/21ea644069ca01db915b7e0f3a8802bdf9b02a6b2c403489cd4b2f8a1b9cb3a2) |
| It sold again, and 50 USDC of that sale went to its debt | [`94f89785…`](https://stellar.expert/explorer/testnet/tx/94f89785dc34316a3d3927e3639035285fbeb4362c3ff80dfcb7aee60f883f8e) |

A third shop with 600 USDC of sales and no approval was refused.

**Shops and lenders from before the switch.** A till is tied to the vault it was opened with. Older tills keep working, repay what they owe to the first vault and can't take new advances. Lenders in the first vault see a button to cash out under **My money**. `first` in [`deployments/testnet.json`](../deployments/testnet.json) holds the first vault and factory, and [`testnet-first-vault.json`](../deployments/testnet-first-vault.json) its full record.

## Demo shops

[`scripts/demo-shops.mjs`](../scripts/demo-shops.mjs) plays three shops, a customer for each and a lender on the live app, so there is always recent activity to look at. A [GitHub Actions schedule](../.github/workflows/demo-shops.yml) runs it about every 30 minutes. GitHub can skip scheduled starts, so each run trades for about five hours and then starts the next one. It ends on the date under `demo` in [`deployments/testnet.json`](../deployments/testnet.json).

- **What a round does.** Each shop makes one sale, at the counter or through its online store, and moves earlier orders along. Shops also refund, borrow when their limit allows, repay from sales and withdraw. The lender adds or cashes out a little.
- **What is real.** The transactions, and every rule they pass through. The trade isn't: the script sends takings back to the customers and starts again.
- **Labels.** The names end in "(demo)", the vault lists them as automated demo shops, and `GET /api/tills` marks them with `demo` and leaves them out of `totals`.
- **View-only dashboard.** `/merchant?demo` opens a demo shop's dashboard without a wallet. `GET /api/commerce/demo/:till` serves its store and orders to anyone, without customers' notes or order links. It answers for these shops only.
- **Keys.** Every demo wallet comes from one secret, `DEMO_SEED`. It is only ever used on testnet.

To play your own, set `DEMO_SEED` and run `npm run demo:shops`. Add `-- --who` to print the addresses for `deployments/testnet.json`.

## Cross-chain deposits with Circle CCTP

A customer (or lender) with USDC on **Base, Ethereum or Arbitrum** (Sepolia testnets) can land it on Stellar from inside the app ([`apps/web/src/lib/cctp.ts`](../apps/web/src/lib/cctp.ts)):

1. **Burn on the source chain** (MetaMask or any injected EVM wallet): `depositForBurnWithHook` to Stellar (CCTP domain 27). Following [Circle's rules for Stellar](https://developers.circle.com/cctp/references/stellar), the mint recipient and caller are Circle's `CctpForwarder` contract and the hook data names the user's Stellar wallet. Fast transfer, so it's attested in seconds; Circle's fee is about 0.01%.
2. **Attestation:** the app polls Circle's Iris API until the burn is signed.
3. **Mint on Stellar:** `CctpForwarder.mint_and_forward` needs no signature, so the app submits it through our relayer. The user pays no Stellar fee.
4. **Pay:** the payment page sees the USDC that arrived and pays the till with it in one transaction (on testnet through the USDC swap above).

If the page is closed mid-transfer, it picks the transfer up again on the next visit.

## For the shop counter

- **Staff phones.** The merchant shows a pairing QR on the dashboard; a staff member scans it and their phone becomes a register for the shop (`/terminal/<till>`). It rings up sales and shows the payment QR, but it holds no keys, so it can't withdraw, refund or borrow. Payments always land in the merchant's till.
- **Tips.** Customers add 10/15/20% or a custom tip on the payment page. The tip is recorded on-chain separately from the price (`pay_tip`).
- **Refunds.** Full or partial, from the activity list. The money goes back to the wallet that paid, comes out of the merchant's balance (pulled from Blend if needed), and is taken off that period's sales, so refunded sales don't count towards an advance.
- **Receipts.** `/receipt/<till>/<order>`: shop name, amount, tip, refunds, time and the payment transaction, all read from the chain. Printable.
- **Local currency.** The merchant picks EUR, GBP, CHF, CAD, MXN, ARS, BRL or THB; prices, the keypad and receipts show the local amount next to USD, using the [Reflector](https://reflector.network) fiat oracle on Stellar (`CCSSOH…NV4W` on testnet). Payments still settle in USDC.
- **Books.** One click downloads a CSV of sales, tips, refunds, transfers and withdrawals with transaction hashes.

Older tills keep the code they were opened with; the app checks `version()` and only offers tips, refunds and the shop name on tills that have them ([`scripts/upgrade-till.sh`](../scripts/upgrade-till.sh) ships new till code to the Factory).

## Indexing events beyond the RPC retention window

The public Stellar RPC keeps about seven days of contract events. The [indexer](../apps/server/src/indexer.ts) reads the Factory, Capital vault and swap first, then all known tills, including those created in the same window. It commits events, new tills and the last complete ledger in one transaction. Each event ID is unique within a deployment.

**On Vercel**, connect a dedicated PostgreSQL database (for example, pooled Neon) to Production using the server-only `DATABASE_URL` or `POSTGRES_URL`, then redeploy. Keep preview databases separate. The [Postgres adapter](../apps/server/src/postgres.ts) creates its tables on first use and backfills from the deployment's start ledger. A different factory or start ledger gets a separate history. No manual schema changes are needed.

1. Request `GET /api/indexer` after deployment. Verify `storage` is `postgres`, check event and till counts and confirm the ledger advances on later requests. On Neon, look for `provider` set to `neon`. The `resumedFromLedger` field shows the checkpoint this server instance read before syncing (zero for an empty database). Without a connection string, Vercel reports `temporary` and each cold start depends on RPC retention.
2. Production runs a daily sync via Vercel Cron (scheduled in the 03:00 UTC hour). History requests also refresh the index. Monitor the ledger and cron results, and enable database backups. A failed database connection returns HTTP 503 without switching to temporary storage.
3. If the next ledger has expired, indexing stops at the last complete window. Use an RPC with the missing range or restore a more recent complete backup before retrying. Never advance the checkpoint past missing events.

**Locally**, the API defaults to a SQLite file with continuous polling. A new copy starts at the oldest ledger the RPC still has. It reports the missing range under `gaps` in `GET /api/indexer`, and the lender pages say that older shops and activity aren't shown. The hosted app has the full history. A local copy left off for more than about seven days stops at its last complete ledger; delete `apps/server/data/index-testnet.db` to start a new index. For the PostgreSQL integration test, point `TEST_DATABASE_URL` at a disposable database and run `npm test -w @mallow/server`.

Endpoints: `GET /api/indexer` (status), `GET /api/tills` (every listed till with all-time sales, tips, refunds and orders, plus combined totals for all tills), `GET /api/tills/:id/events` (a till's full history), `GET /api/capital/events` (the latest advances, repayments, deposits and withdrawals, at most 200, or one lender's own with `?lender=`), `GET /api/capital/loans` (the latest loan event of every shop that ever borrowed). With a partial local index, the lists carry `partial: true`, the totals are left out, and a till opened before the index began returns HTTP 503 so the app reads the RPC instead.

The app reads a till's history from the indexer and fills in the last few seconds from the RPC, so activity, receipts and CSV exports cover the till's whole life. If the API isn't running it falls back to the RPC alone and says so on the page. The lender page lists merchants with their sales, except those who chose not to be listed, and the vault's activity.

### What is private and what isn't

Payments, tips, refunds, sales, advances and repayments are public on Stellar. Nothing in the app changes that. What Mallow controls is what it shows and who can read what it stores:

| Control | What it does |
|---|---|
| Public business listing (Settings) | The owner proves they own the till, then lists or hides it. `GET /api/tills` leaves out a hidden till's whole row. The combined totals still count it. `GET /api/tills/:id/events` still answers for anyone who knows the till's address, because receipts need it. |
| Order links | `GET /api/commerce/order/:till/:key` returns 410 from 24 hours after pickup or a full refund ([`linkEnds`](../apps/server/src/commerce/model.ts)). Orders that ended before December 26, 2026 keep their links until January 25, 2027. The signed-in merchant keeps every order. |
| Contact and notes | A seller can publish one WhatsApp number, phone or email ([`contactOf`](../apps/server/src/commerce/model.ts) accepts only plain numbers and addresses). It shows on the shop, its orders and expired order links. Order notes are stored with the order, never on Stellar. The seller and anyone with the order link can read them. |
| Items sold | Receipts are public by order number, so they never include items. The signed-in seller sees them in Activity and on receipts opened from the dashboard (`GET /api/commerce/manage/sale/:id`). Keypad sales have no items. |
| Hide amounts | The eye beside a balance or page title masks amounts across the seller and lender workspaces on that device. Payments and approvals always show theirs. |
| Notices | Checkout and the advance form say what will be public before the person approves. |

## On testnet

Deployed 2026-12-17, with a new vault and factory since 2026-12-28 ([`deployments/testnet.json`](../deployments/testnet.json)). Sales periods last 1 hour.

| Contract | ID |
|---|---|
| Vault | [`CBLHIDXMN3PFKJOUPIGFNB332QTGVP37FIJOKTDHNNPHF74GWFAZXTUI`](https://stellar.expert/explorer/testnet/contract/CBLHIDXMN3PFKJOUPIGFNB332QTGVP37FIJOKTDHNNPHF74GWFAZXTUI) |
| Factory | [`CDSWZC5FR4UR7BPRGULFPIZYD6VWWWATI44L2K2GFSIGFWFUC7ZPLCHN`](https://stellar.expert/explorer/testnet/contract/CDSWZC5FR4UR7BPRGULFPIZYD6VWWWATI44L2K2GFSIGFWFUC7ZPLCHN) |
| First vault (closed to new advances) | [`CDPZAOVZFAY3Y4G2S2YJYUSUAESB2DE2DSVAP2UFQ7AMUPIYOTILP72A`](https://stellar.expert/explorer/testnet/contract/CDPZAOVZFAY3Y4G2S2YJYUSUAESB2DE2DSVAP2UFQ7AMUPIYOTILP72A) |
| First factory (its tills still work) | [`CBM2ZMKGA3TVUM5ESTCDHKTLSDJ7V7HRTZERZL7SCQXFNFOLPMKTCLHZ`](https://stellar.expert/explorer/testnet/contract/CBM2ZMKGA3TVUM5ESTCDHKTLSDJ7V7HRTZERZL7SCQXFNFOLPMKTCLHZ) |
| Till code (wasm hash) | `7720576d34d1edc59b63a26bc94e7306bb9057bb89844b9be9864173f6e4871a` |
| USDC swap (testnet only) | [`CA25MKVO7MAT2L7YQ6R3PWIODU6KGBNZWOZJFNXBMTCVKY2V7GE27JFM`](https://stellar.expert/explorer/testnet/contract/CA25MKVO7MAT2L7YQ6R3PWIODU6KGBNZWOZJFNXBMTCVKY2V7GE27JFM) |
| [Orbit Café storefront](https://mallowpay.vercel.app/s/orbit-cafe) | [`CDXYHQHOXNGENKPCGXL2FLFCPSRBXQXO2AKPGESZ2GMHZW4PXZZGRAGF`](https://stellar.expert/explorer/testnet/contract/CDXYHQHOXNGENKPCGXL2FLFCPSRBXQXO2AKPGESZ2GMHZW4PXZZGRAGF) |
| Original showcase till "Tillfront Demo Café" | [`CDIUJKXW67ZFO452B2WQY7Q23FSXTKZJCW77RM4XIZ4XKBB552VSLLSB`](https://stellar.expert/explorer/testnet/contract/CDIUJKXW67ZFO452B2WQY7Q23FSXTKZJCW77RM4XIZ4XKBB552VSLLSB) |
| Blend testnet pool (not ours) | [`CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF) |
| Circle CCTP forwarder (not ours) | [`CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`](https://stellar.expert/explorer/testnet/contract/CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ) |
| Reflector fiat oracle (not ours) | [`CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`](https://stellar.expert/explorer/testnet/contract/CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W) |

The [Orbit Café receipt](https://mallowpay.vercel.app/receipt/CDXYHQHOXNGENKPCGXL2FLFCPSRBXQXO2AKPGESZ2GMHZW4PXZZGRAGF/1033368970075359) and [payment transaction](https://stellar.expert/explorer/testnet/tx/3d6c21ea58f7515c134ef7921be0a655193c3ea423179455b77d86744a2e6877) correspond to order #075359. The original showcase transactions below belong to a different merchant.

### Deployment and showcase transactions

| What | Transaction |
|---|---|
| Deploy the first vault | [`b5c9cf8c…`](https://stellar.expert/explorer/testnet/tx/b5c9cf8c54b56297629f5ca01565fbccb479002803a9c49d16deb96f753bafbb) |
| Deploy the first factory | [`b7072cf4…`](https://stellar.expert/explorer/testnet/tx/b7072cf493cbe23b2f29bb3b95956245f5857fde04b12172a21aab57515a3594) |
| Link vault and factory | [`60b0f7cb…`](https://stellar.expert/explorer/testnet/tx/60b0f7cbec5a70e4d5b523c1ff8b91424a97fcc0db83e3cf2836761eccec63ed) |
| Lender deposits 200 USDC | [`e655d687…`](https://stellar.expert/explorer/testnet/tx/e655d6878665892a162d7a6f1cade8bacdb1ae8b7f0887907ef201016b730145) |
| Merchant opens a till | [`a395eb56…`](https://stellar.expert/explorer/testnet/tx/a395eb565b3819a2e6c494ae6877ec1eac0c8d7dca4037ca339a18cc939fc0ed) |
| Merchant names the shop | [`3e4f677e…`](https://stellar.expert/explorer/testnet/tx/3e4f677e9a7b25ebac4bdd9e6b90dc5ae1693acfdcfd9b62710b8b8c7a25cff1) |
| Customer pays $4.50 + $0.50 tip | [`0b8d00b4…`](https://stellar.expert/explorer/testnet/tx/0b8d00b452f39ee2998178c8d841cc24a2eddfde4d7e5ce09923151000692414) |
| Customer pays $3 with Circle's USDC (the CCTP token), swapped in the same call | [`2d400709…`](https://stellar.expert/explorer/testnet/tx/2d400709094c13e5b0d3cfedfcd67c441636894754bb4454ad202b42ae76a6cc) |
| Merchant refunds $0.50 | [`20ea42f7…`](https://stellar.expert/explorer/testnet/tx/20ea42f7c6b85868653ea50050407a44e5b913eb7ac53b63e8cdbb6da45aa18d) |
| Idle balance into Blend (keep $2 ready) | [`60f3059b…`](https://stellar.expert/explorer/testnet/tx/60f3059b855e59a41ee960ae19b0be33e31325f6eb871c5cf1eb660bdf2b8c37), [`543abe45…`](https://stellar.expert/explorer/testnet/tx/543abe4558df8d86ea2f3023c969c8e4bc55a7b7d6f7baf2b6e44019ecdf8a75) |

The cash advance needs sales in 2 of the last 4 periods, so on this deployment it unlocks after a merchant has sold in two different hours. The full advance cycle ran on the trial deployment of 2026-12-15 (still on testnet, record in [`deployments/testnet-trial-2026-12-15.json`](../deployments/testnet-trial-2026-12-15.json), 60-second periods):

| What (trial deployment) | Transaction |
|---|---|
| Merchant draws a $20 advance | [`02ce4c1e…`](https://stellar.expert/explorer/testnet/tx/02ce4c1ee932b27b4c18d96a7d92fd6e4d31f88b442d8a5b74b7fc0ed07a51e3) |
| $30 sale: $3 repaid automatically | [`d0eb1e4c…`](https://stellar.expert/explorer/testnet/tx/d0eb1e4cd5d8595434967dadca5f9b235c0d9c5a2003fcb5c2e4a760abe79fe3) |
| Plain transfer to the till, split by `sync` | [`8b884116…`](https://stellar.expert/explorer/testnet/tx/8b88411657eb95ac436b541ad3a11bc525308c90201bf07867dc0006e21eaef6), [`e743b445…`](https://stellar.expert/explorer/testnet/tx/e743b4459e36f1b3f102b75876fcb9516a1e43a4eac8daa1be4d581b7f652570) |
| Withdrawal pulled back from Blend | [`3801e0d3…`](https://stellar.expert/explorer/testnet/tx/3801e0d31d9b1ae6b7fa3ebf3cda355129919a812619f72ef0b9907828cae0bb) |

The trial's other transactions (passkey relayer, tips and refunds in the browser) are linked under "What works today".

## What works today

- [x] [Orbit Café](https://mallowpay.vercel.app/s/orbit-cafe) on the live site. Paid 6.00 test USDC plus a 0.60 tip using the demo wallet. Marked order #075359 ready, completed pickup and verified one paid order, two items and 6.60 in net sales.
- [x] Separate production passkey test on 2026-12-24 with virtual authenticators in desktop and mobile browser layouts. Verified [sponsored checkout](https://stellar.expert/explorer/testnet/tx/8861429801d151f028e49d6e12a5f7ce0177ea70749d6d45c56be093b41f0eab), returning customers paying by QR, [refunds](https://stellar.expert/explorer/testnet/tx/fe71f0d2fa0749a97576966eacc1dc8be0b18296ba35fad45bb2057d4b6e6202) and merchant analytics.
- [x] Pickup storefronts with shareable catalogues, carts, order tracking and sales analytics. Tested a 14.75 test USDC purchase through pickup using demo wallets. On the production site, tested the passkey journey with a virtual authenticator on 2026-12-23: sponsored wallet creation, store sign-in, a tipped 7.80 test USDC purchase, a QR purchase after signing in on a second browser, a partial and a full refund, pickup and analytics. Browser extension sign-in for store management has not been tested.
- [x] Till, Capital vault, Factory and mock pool contracts
- [x] 62 integration tests, run against the compiled wasm: payments and duplicate orders, direct-transfer accounting, period bucketing, underwriting limits, full advance lifecycle with automatic repayment, repayment can't be bypassed, LP share price and liquidity limits, write-offs, yield accrual and auto-divest on withdraw, factory deployment, the testnet USDC swap (1:1, pay-through with repayment split, vault deposit, reserve limit), tips (recorded, split for repayment), refunds (partial/full, over-refund and unknown orders rejected, merchant-only, pulled from Blend, removed from underwriting), shop name
- [x] Typed TypeScript clients generated from the contracts ([`packages/`](../packages))
- [x] Testnet deploy script ([`scripts/deploy.sh`](../scripts/deploy.sh)) and keeper bot ([`apps/keeper`](../apps/keeper))
- [x] Full end-to-end run on testnet against the **real Blend pool** (trial deployment on 2026-12-15: till creation, LP deposit, payments, advance, automatic repayment from a sale and from a plain transfer, yield deposit into Blend, withdrawal back out of Blend), plus the keeper discovering the till and syncing a direct transfer. Reproducible with [`scripts/smoke.sh`](../scripts/smoke.sh).
- [x] Clean testnet deployment on 2026-12-17 with a funded vault, a showcase till and real transactions ([On testnet](#on-testnet))
- [x] Web app ([`apps/web`](../apps/web)): merchant dashboard (balance, yield, sales history, advance offer and repayment progress, withdraw, keep-liquid setting), till keypad with payment QR / link, customer payment page, lender page with live vault stats. Clicked through end to end on testnet with demo wallets: open till, two QR payments, take advance, automatic repayment from the next sale, move idle balance into Blend, lender deposit.
- [x] Demo wallets (throwaway testnet keys, auto-funded and USDC-enabled) and a test-USDC faucet ([`apps/server`](../apps/server)), so the app can be tried without installing a wallet
- [x] Passkey wallets with sponsored fees for merchants, customers and lenders. The relayer is tested on testnet (a sponsored payment [went through](https://stellar.expert/explorer/testnet/tx/94ebc7b42b41bf83148c3b7b24ea2e873215f9f4ce14b56f72779fa2783b43bb); calls outside the allow-list are refused). Creating a passkey and paying with it was tested with a virtual authenticator. A person also created a passkey on a Windows laptop and approved a sponsored 3.50 test USDC payment on the preview ([tx](https://stellar.expert/explorer/testnet/tx/ba5136d73a3ee117a01522bb4b5a2a855e375ece7068f26cfade0d1d8a18a96f)).
- [x] Circle CCTP deposits from Base / Ethereum / Arbitrum Sepolia into a Stellar wallet, then paying a till or funding the vault with them. Checked on testnet: the USDC swap pays a till with Circle's USDC in one transaction, with the automatic advance repayment ([tx](https://stellar.expert/explorer/testnet/tx/1f3b7ac51eeec65810ca27cbac55905f8bcc05d259aab577e132a30ac147cce8)); the relayer submits `mint_and_forward` to Circle's forwarder; Base Sepolia's TokenMessengerV2 accepts our burn call to Stellar (simulated). **Not yet run end to end** with a real burn from an EVM wallet.
- [x] Shop counter features, clicked through on testnet with a demo wallet: opened a v2 till, set the shop name, picked BRL, paired a staff terminal, rang up $4 there, paid it with a 10% tip ([tx](https://stellar.expert/explorer/testnet/tx/673dbfbf08a3dbffa2a446593d85d1425095e561371418270e95e7926b31ed14)), the terminal showed the payment and tip, receipt with BRL amount, $1 partial refund from the activity list ([tx](https://stellar.expert/explorer/testnet/tx/2462108f0a7434aa61473dc17d3f29bf25baeb7ab0b301f53fad2c7e28393b00)), CSV export.
- [x] `npm run demo` from a fresh clone (no `node_modules`, no keys, Node only): installed, built the clients, created and funded its own testnet account, borrowed 200 test USDC from Blend for the faucet, started the API, indexer and web app; the faucet and the fee relayer worked with that account
- [x] Event indexer: replayed 29 events across six testnet tills in PostgreSQL and matched the SQLite backup. Tested restart, concurrent syncs, rollback and expired ledger handling.

## How to run

### Run the demo (one command)

```bash
npm run demo
```

Needs only **Node.js 22.13+** (no Rust, no Stellar CLI, no wallet). It:

1. installs dependencies and builds the contract clients (first run only),
2. checks that the contracts in [`deployments/testnet.json`](../deployments/testnet.json) are live on testnet,
3. sets up the API's testnet account: yours if `FAUCET_SECRET` / `SPONSOR_SECRET` are in the environment or `.env`; otherwise it creates one, funds it with friendbot, and borrows 200 of Blend's test USDC against 3,000 test XLM so the in-app faucet works. The key is kept in `apps/server/data/demo-keys.json` (git-ignored) and reused next time,
4. starts the API (faucet, fee relayer for passkey wallets, event indexer) and the web app on free ports, and prints the URL. Ctrl+C stops both.

Open `/app`, choose **Try the demo** or a passkey, then pick **Seller** or **Lender**. Use the workspace switcher to move between them with the same wallet. The app remembers your last workspace. If you used two different wallets before this update, open the wallet menu to access the other saved wallet. Checkout keeps a separate customer session.

Open `/merchant` directly to create a till, ring up a sale and pay from the QR screen. Open `/lend` to explore the pool or manage your position. Earnings are shown only when the available vault history reconciles to your current shares. A local copy that started after the deployment's first week adds a note that earlier deposits may be missing. They're worked out from the lender's own deposits and withdrawals, up to 1,000 of them, so other people's activity doesn't affect them. Past that limit, Mallow withholds the totals because earlier deposits might be missing. **Everyone** lists the vault's latest 200 events.

### Try a storefront

1. Open a till and go to **Store**. Sign the wallet challenge to manage the catalogue. The API verifies till ownership and grants an eight-hour session, kept for that browser tab. Signing in does not transfer funds.
2. Choose a permanent shop link, add pickup instructions and publish. Add products with a price in test USDC, optional photo, category and stock count. Hide products to take them off the menu.
3. Open `/s/<shop-link>` in a second browser. Add products to the cart and check out directly or scan the payment QR on another device. Keep the order link private. Anyone with it can see the items and pickup status.
4. Pay on Stellar testnet. In **Store → Orders**, mark a paid order ready and then completed at pickup. Choose **Refund order** to open its payment and refund some or all of it. After a full refund you can put the items back in stock. Adjust stock manually for partial refunds.
5. **Analytics** covers catalogue orders from direct checkout and payment QR. Net sales include tips and deduct refunds on the original payment date. A fully refunded order doesn’t count as an order or as items sold. Keypad-only sales remain in **Activity**.

The API stores catalogues, photos, reservations and pickup records off-chain. Local development defaults to SQLite in `apps/server/data/commerce-testnet.db`. On Vercel, set a server-only `DATABASE_URL` or `POSTGRES_URL` for PostgreSQL with permission to create the `mallow_commerce` table. Use a separate database for previews. Without shared storage the hosted store API returns an error. Keep the event indexer running to pick up payments and refunds when the customer closes checkout.

This testnet demo supports pickup only, with up to 200 products per shop. Checkout holds stock for 15 minutes. The till contract can still receive late payments. Review stock warnings and mismatched payments before handing over goods.

### Automatic testnet faucet refills

Before each grant, the API checks the faucet's balance of Blend test USDC. With two grants or less remaining (50 USDC by default), it supplies 3,000 test XLM from the faucet account as collateral and borrows another 200 test USDC from the configured Blend pool. Each batch adds to that account's testnet debt. Below 3,100 test XLM, the API first asks [Friendbot](https://github.com/stellar/friendbot) to top up the same account.

This runs on demand, including on Vercel. Use a dedicated testnet `FAUCET_SECRET` with the Blend USDC trustline. Set `FAUCET_AUTO_REFILL=0` to serve only the existing balance. Refills depend on Friendbot, the pool's available liquidity and its collateral requirements. If a refill fails, the API serves any remaining full grants and tries again on the next request. An empty faucet returns HTTP 503 without applying the ten-minute cooldown.

The rest of this section is for building and deploying the contracts yourself.

### Prerequisites
- Rust (stable) with the `wasm32v1-none` target: `rustup target add wasm32v1-none`
- [Stellar CLI](https://developers.stellar.org/docs/tools/cli) 30.0.1+
- Node.js 22.13+
- bash (on Windows: Git Bash)

### Build and test the contracts
```bash
./scripts/test.sh        # builds wasm into ./wasm, then runs all integration tests
```

### Deploy to testnet
```bash
stellar keys generate mallow-admin --network testnet --fund   # once
YIELD=blend ./scripts/deploy.sh    # real Blend testnet pool + its test USDC
# or
YIELD=mock  ./scripts/deploy.sh    # own test USDC + mock pool
# add VAULT=protected to either for the vault with lender protections
```
Writes `deployments/testnet.json`. Then, for cross-chain deposits:
```bash
./scripts/deploy-cctp.sh   # records Circle's CCTP addresses; on testnet deploys and funds the USDC swap
```

### Run the web app
```bash
npm install
npm run bindings && npm run build:clients     # typed clients from ./wasm (after ./scripts/build.sh)
# API (optional): test-USDC faucet for demo wallets, and the fee relayer for passkey wallets
FAUCET_SECRET=<testnet account holding the token> SPONSOR_SECRET=<funded testnet account> npm run api
npm run web                                    # http://localhost:5173
```
If port 8787 is taken, run the API with `PORT=8788` and the web app with `API_PORT=8788`. Without a Postgres URL the local indexer keeps its database in `apps/server/data/` (`INDEX_DB` to move it, `INDEXER=0` to turn it off).

Cross-chain deposits need an EVM wallet (MetaMask, Rabby) on Base, Ethereum or Arbitrum Sepolia with a little test ETH for gas, and test USDC from [faucet.circle.com](https://faucet.circle.com).

Open `/merchant` to open a till and take a payment (the QR / "Open payment page" link is the customer side), `/lend` to fund the vault. Browser wallets (Varial/Freighter, LOBSTR, xBull…) must be set to **Testnet**; or use the built-in demo wallet.

### Run the end-to-end flow on testnet
```bash
# MERCHANT needs a trustline to the deployment's token; LP and CUSTOMER need some of it.
MERCHANT=<identity> PERIOD_OVERRIDE=60 ./scripts/smoke.sh
```
Prints and saves a stellar.expert link for every transaction (`deployments/testnet-smoke.log`).

On testnet, Blend's test USDC can't be minted. One way to get some is to borrow it from the Blend pool against test XLM collateral (`submit` with request types 2 = supply collateral, 4 = borrow).

### Run the keeper
```bash
cp .env.example .env               # set KEEPER_SECRET to a funded testnet account
npm install
set -a; . ./.env; set +a; npm run keeper
```

### Windows notes
If the project lives in a deeply nested folder, Rust build paths can exceed Windows' 260-character limit. Point the build output somewhere short first:
```bash
export CARGO_TARGET_DIR=C:/rust-target
```

## Honest notes

- **Testnet only.** Nothing here is audited. Do not use real funds.
- **Testnet USDC.** With `YIELD=blend` the app uses Blend's own testnet USDC (required to earn Blend yield on testnet), not Circle's testnet USDC. With `YIELD=mock` it uses a test token we issue, and yield is simulated by the mock pool.
- **Two testnet USDCs.** CCTP mints Circle's test USDC; our tills use Blend's. The [`usdc_swap`](../contracts/usdc_swap/src/lib.rs) contract bridges them 1:1 from a reserve we fund. On mainnet it isn't needed.
- **Refunds and advances.** The advance repayment already taken from a refunded sale stays with the vault; the merchant bears it.
- **Staff pairing is a link.** Anyone with the pairing link can show payment QR codes for the shop. That can't take money from the merchant (payments only go into the till), but the link should be treated like a shop key card.
- **History availability.** PostgreSQL retains indexed events across redeployments. An outage longer than Stellar RPC retention can leave new events unavailable until an archive is connected. The local SQLite demo requires a persistent filesystem.
- **Exchange rates are for display.** Reflector's testnet feed covers 8 currencies (no NGN or KES there yet).
- **Period boundaries.** A till buckets sales by period. If a period ends between a transaction's simulation and its execution, the transaction fails once; the app re-simulates and retries.
- **Faked sales.** No contract can tell a real customer from an owner paying their own till. That's why a person [checks each shop](#protecting-lenders) before it can borrow.
- **Bypass risk.** Repayment is enforced on all money that reaches the till. A merchant could still ask customers to pay a different address. Like card-processor merchant cash advances (Stripe Capital, Shopify Capital), the protection is economic: limits grow with history, and bypassing loses access to future credit. A till that stops repaying is written off and blocked.
- **Underwriting is deliberately simple** (a share of recent sales). It is a starting point, not a credit model.

## License

Apache-2.0
