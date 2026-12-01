# Mortgage x402 demo — server-to-server pay-per-call on Canton

An end-to-end example of the `@chainsafe/x402-*` SDK: a home-mortgage application where the
lender's backend **pays a credit bureau per credit-score pull** in Canton Coin or a registry token
such as USDCx, via x402.
The payment is machine-to-machine (no wallet UI, no human) — the canonical Phase-1
server-to-server story.

## The three apps

| App | Role | Package | Uses |
| --- | --- | --- | --- |
| `mortgage-ui` | Applicant-facing form (React/Vite) | `@chainsafe/x402-example-mortgage-ui` | — |
| `mortgage-backend` | Lender backend — **x402 payer** | `@chainsafe/x402-example-mortgage-backend` | `@chainsafe/x402-server-sdk` |
| `credit-bureau` | Bureau API — **x402 merchant** | `@chainsafe/x402-example-mortgage-bureau` | `@chainsafe/x402-express` |

**Where money moves:** only **mortgage-backend → credit-bureau** (`PRICE` in `PAYMENT_ASSET`,
0.05 CC by default, settled on Canton). The UI → backend call is an ordinary web request.

## Flow

```
UI  ──apply──▶  mortgage-backend ──GET /v1/credit-score──▶  credit-bureau
                       │                                        │ 402  (PRICE in PAYMENT_ASSET)
                       │◀───────────────── 402 ─────────────────┘
                       │ CantonX402Payer signs that transfer
                       │──── retry with PAYMENT-SIGNATURE ─────▶ verify + settle (facilitator)
                       │◀───── 200 report + PAYMENT-RESPONSE ────┘
                       │ apply lending policy (score / LTV)
UI ◀── decision + on-chain receipt (updateId) ──┘
```

## Prerequisites

- A reachable **facilitator** (`FACILITATOR_URL`) with a **merchant API key**
  (`FACILITATOR_API_KEY`) mapped to `BUREAU_PARTY` (the bureau must be an allowed `payTo`).
  External users target **DevNet** (the facilitator is a blackbox).
- A **funded payer party** with its Ed25519 key (`PAYER_PARTY_ID` /
  `PAYER_PRIVATE_KEY`, base64), reachable via a participant Ledger API (`LEDGER_CLIENT_URL`)
  whose OAuth the wallet-sdk can use.
  - **LocalNet:** run the facilitator's LocalNet stack, then let the bootstrap script below
    onboard + fund a payer party and provision the bureau — it writes `.env` for you.
  - **DevNet:** a funded party's exported key + your DevNet participant URL + OAuth client
    credentials (`CANTON_OAUTH_CLIENT_ID` / `_SECRET`).
- `AMULET_REGISTRY_URL` — the Token Standard registry (validator scan-proxy) for the network.

## Run — LocalNet (dev scripts)

Assumes the facilitator's LocalNet stack + facilitator are running (facilitator in
`FACILITATOR_MODE=single-tenant`, so no merchant API key is needed).

```bash
pnpm install                       # from the repo root
pnpm -r --filter "./packages/*" build

# 1. Provision a funded payer + the bureau on LocalNet and write examples/mortgage/.env.
#    Self-contained (pure Node) — talks to the LocalNet validator/ledger on localhost.
node examples/mortgage/scripts/bootstrap-localnet.mjs

# 2. Start the three apps (three terminals, or use &):
pnpm --filter @chainsafe/x402-example-mortgage-bureau  dev
pnpm --filter @chainsafe/x402-example-mortgage-backend dev
pnpm --filter @chainsafe/x402-example-mortgage-ui      dev
# open http://localhost:5173  (default SSN 888-77-6666 underwrites to APPROVED)
```

Quick checks without the UI (after the bootstrap + the apps are running):

```bash
curl "http://localhost:4001/v1/credit-score?subject=cust_1042"          # → 402 { accepts: [...] }
curl -XPOST localhost:4002/apply -H 'content-type: application/json' \
  -d '{"name":"Ada Lovelace","ssn":"888-77-6666","propertyPrice":500000,"loanAmount":400000}'  # → 200 { decision, credit, payment.updateId }
```

> **LocalNet provisioning** is what `bootstrap-localnet.mjs` handles: it discovers the
> synchronizer/DSO, onboards a funded payer external party + a receivable bureau party via
> the validator admin API (unsafe self-signed auth), and writes the `.env`. It does not
> write `NETWORK_ID` — the network id is the fixed name `canton:localnet`, which both apps
> default to; only the DSO party is per-instance, and only the backend reads it. The bureau
> quotes Canton Coin by its instrument id (`"Amulet"`) and reads the registry admin and the
> synchronizer from the facilitator's `/v2/supported`. On **DevNet** you
> instead bring your own funded party (its exported key + participant URL + OAuth) and copy
> `.env.example` → `.env` by hand.

## Paying in another asset

Set `PAYMENT_ASSET` to the instrument id, e.g. `USDCx`, and `PRICE` to the price in it. The
bureau quotes `PRICE` in that asset; the backend pays in it, the amount the 402 asks. Neither has
code per asset. The bureau reads the instrument's admin from the facilitator's `/v2/supported`,
and so does the backend (from `FACILITATOR_URL`). On DevNet and MainNet the backend then uses
that admin's registry on DA's Registry Utility, which hosts USDCx's registry, and sends it no
credentials. For a token on another registry, or on LocalNet, set `PAYMENT_ASSET_REGISTRY_URL`,
and `PAYMENT_ASSET_ADMIN` to pin the admin.

A registry-token payment settles only when all of these hold (USDCx as the example):

- **The facilitator serves it** on the network: its `/v2/supported` lists it beside Amulet
  (the facilitator's `CANTON_TOKENS`). Until it does, the bureau answers 500 naming the assets
  it serves, and the backend fails at startup reading the admin. The facilitator must also
  trust the registry's operator and the token's provider; DA doesn't publish DevNet's USDCx
  provider yet, so a DevNet facilitator refuses USDCx.
- **The bureau can receive it:** `BUREAU_PARTY` holds the registry's own `TransferPreapproval`
  for the token's registrar (DA Registry Utility's, for USDCx). The facilitator's preapproval API
  sets up Canton Coin only.
- **The payer holds it.** Without enough, the backend answers `paying in USDCx failed: …`.
- Both participants have the registry's packages vetted.
- For a token the facilitator prices, the price clears its USD floor (`X402_MIN_AMOUNT_USD`, $2
  unless the facilitator lowers it). It prices Canton Coin and a token it pegs to the dollar
  (`usdPeg`, as USDCx, at $1, so 0.05 USDCx needs a floor of $0.05 or less); any other token
  has no price and skips the floor.

## Run — docker-compose

Images build from the monorepo root (the apps depend on the workspace packages). The UI's
nginx proxies `/api` → the backend; the backend reaches the bureau by service name.

**DevNet** (base compose — the apps reach the facilitator/participant over public URLs from
`.env`):

```bash
cp examples/mortgage/.env.example examples/mortgage/.env   # NETWORK=devnet, real FACILITATOR_URL, participant, OAuth, funded party key
cd examples/mortgage
docker compose up --build
# open http://localhost:5173
```

**LocalNet** (add the overlay — joins the LocalNet `localnet` docker network so the
containers reach `canton` / `splice` / `x402-facilitator` by service name; requires the
facilitator LocalNet stack running):

```bash
cd examples/mortgage
node scripts/bootstrap-localnet.mjs   # provision parties + write .env (once)
docker compose -f docker-compose.yml -f docker-compose.localnet.yml up --build
# open http://localhost:5173
```

## Configuration

Every setting is env-driven — see [`.env.example`](./.env.example) for the full list and
per-network notes. Highlights: `NETWORK`, `FACILITATOR_URL` / `FACILITATOR_API_KEY`,
`BUREAU_PARTY`, `LEDGER_CLIENT_URL`, `PAYER_*`, `PAYMENT_ASSET` / `PRICE`, `AMULET_REGISTRY_URL`,
and the lending policy (`APPROVE_MIN_SCORE`, `MAX_LOAN`, `MAX_LTV`).

> Credit scores are **synthetic + deterministic** (derived from the applicant's SSN), so the
> demo is reproducible with no external data source. The loan amounts are USD labels; the
> credit pull settles in `PAYMENT_ASSET`.

## Notes / gotchas (learned running this on LocalNet)

- **Large `PAYMENT-SIGNATURE` header.** The Canton payment payload (the gzipped prepared tx with its
  disclosed contracts) makes the header about 10 KB, much of Node's default 16 KB limit for
  all headers together — so a merchant server should raise `maxHeaderSize` or a paid request
  with a few more headers is rejected with **431**. The
  bureau does this via `http.createServer({ maxHeaderSize })` (see `credit-bureau/src/server.ts`).
- **x402-core version alignment.** The payer and the facilitator must speak the same
  `x402-core` payload contract. A facilitator built against an older `x402-core` rejects a
  newer payload at `/v2/verify`: the payment's spec envelope (`accepted` in place of a
  top-level scheme and network) fails its request check with a `400`, which the middleware
  answers as a `502` `facilitator_error`. Ensure the deployed facilitator runs an
  `x402-core` compatible with the SDK version you install.
