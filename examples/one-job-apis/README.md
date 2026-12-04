# One-job APIs — developer relations demo

Bite-sized paid HTTP jobs in one catalog. Every catalog tool is **live**: each run goes through `@chainsafe/x402-express` `paymentRequired` — `PAYMENT-REQUIRED`, pay, facilitator verify/settle, `PAYMENT-RESPONSE`, then the job result. The **Agent** page runs scripted tasks (**Already in the demo** and **Financial**); **Jobs** is the full catalog; **Till** streams sales over SSE. Some jobs are thin demos (e.g. headless screenshots, the financial books) and say so in the response.

The demo story: a person approves spend with a **passkey** (WebAuthn). ChainSafe **sponsors** the Canton leg on **DevNet** — users never hold a party key in the browser. One **ChainSafe merchant party** receives all tool revenue. Settlement uses the real **facilitator** and **`@chainsafe/x402-server-sdk`** payer on the gateway, not user-signed ledger txs.

**Bulk packs** (`bulk.25` / `bulk.100` / `bulk.500`): one passkey-approved **x402 purchase** grants prepaid **call quota** on the gateway. Each subsequent job still hits the merchant’s normal `POST /v1/{tool}` path and must go through **402 → sign → verify → settle → 200**. Quota only reduces how often we ask for a passkey; it does **not** skip the payment middleware or the facilitator.

---

## Infrastructure seam

This section is what you need to run the demo outside a laptop. **How** you host it (Kubernetes, Ansible, compose, etc.) is up to you — the repo defines **processes**, **URLs**, and **environment**, not your platform manifests.

### Processes

| Process | Package | Default port | Responsibility |
| --- | --- | --- | --- |
| **Merchant API** | `api/` | `8787` (`PORT`) | Catalog handlers, `paymentRequired`, talks to **external facilitator** |
| **Gateway** | `gateway/` | `8790` (`GATEWAY_PORT`) | Sessions, Google OAuth, WebAuthn, daily cap, **sponsored payer** (`CantonX402Payer`), proxies paid calls to merchant |
| **Web UI** | `web/` | dev: `5180` | Static SPA after `pnpm build` → `web/dist` |

**Production browser origin:** users must see **one HTTPS origin** where:

- The SPA is served (root).
- `/gateway/*` reaches the gateway (cookies, OAuth callback, WebAuthn, till SSE).
- `/api/*` reaches the merchant (or the gateway reverse-proxies to `MERCHANT_URL` internally).

Vite dev does that with proxies; in production you terminate TLS once and route those paths (single ingress is the usual shape). **Do not** serve the SPA from a bare object-store URL without the gateway on the same site — passkeys and session cookies will not work.

**Listen address:** set **`HOST=0.0.0.0`** on both processes in containers (default `127.0.0.1` for local dev).

### Payment flow (production)

```mermaid
sequenceDiagram
  participant Browser
  participant Gateway
  participant Merchant
  participant Facilitator
  participant Canton as Canton DevNet

  Browser->>Gateway: Passkey / session (approve call or pack)
  Browser->>Gateway: POST /gateway/v1/{tool}/pay (or quota purchase)
  Gateway->>Merchant: POST /v1/{tool} (no payment header)
  Merchant-->>Gateway: 402 + PAYMENT-REQUIRED
  Gateway->>Gateway: CantonX402Payer.authorize(requirements)
  Gateway->>Merchant: POST /v1/{tool} + PAYMENT-SIGNATURE
  Merchant->>Facilitator: verify + settle
  Facilitator->>Canton: transfer (sponsored payer / fee payer per supported)
  Merchant-->>Gateway: 200 + result + PAYMENT-RESPONSE
  Gateway-->>Browser: receipt + trace for What happened
```

- **Human step:** WebAuthn proves the signed-in user approved this call (or pack purchase) under gateway policy (daily cap, etc.).
- **Ledger step:** Gateway uses **`@chainsafe/x402-server-sdk`** with ChainSafe DevNet credentials after approval. The browser never calls `authorize()`.
- **Merchant:** `payTo` is **one** ChainSafe DevNet party id (config). Prices come from `catalog/`; instrument/synchronizer/`feePayer` must match **`GET {FACILITATOR_URL}/v2/supported`**.
- **Facilitator:** Hosted service URL in merchant env — **not** the in-process stub used for local demo mode.

### What ChainSafe infra provisions (below the seam)

You own packaging and operations. Typical inputs:

| You provide | Used by |
| --- | --- |
| Public **HTTPS** hostname + TLS | `PUBLIC_ORIGIN`, `WEBAUTHN_*`, Google OAuth redirect URIs |
| **Facilitator** base URL (DevNet) | Merchant `FACILITATOR_URL` |
| **Merchant party** on DevNet (single payee) | Merchant config / `deployment` |
| **Sponsor payer** party + key + participant access | Gateway `CantonX402Payer` (wallet-sdk OAuth) |
| Google **OAuth** web client (if not dev-login only) | Gateway `GOOGLE_CLIENT_*` |
| Strong **`SESSION_SECRET`** | Gateway sessions |
| Optional: durable volume for `gateway/data/store.json` | Users, passkeys, quota (demo JSON file today) |

We do **not** prescribe Helm charts or Ansible roles here — generate those against your cluster.

### Environment variables

Copy and fill:

- `gateway/.env.example` → `gateway/.env`
- `api/.env.example` → `api/.env` (when present)

#### Gateway

| Variable | Required | Purpose |
| --- | --- | --- |
| `PUBLIC_ORIGIN` | prod | Browser-visible origin, no trailing slash (e.g. `https://onejob.chainsafe.io`) |
| `MERCHANT_URL` | yes | Merchant base URL **as the gateway reaches it** (cluster DNS or `http://127.0.0.1:8787`) |
| `GATEWAY_PORT` | no | Listen port (default `8790`) |
| `SESSION_SECRET` | prod | Express session signing |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | prod* | Google sign-in (*or `ALLOW_DEV_LOGIN=1` for internal demos only) |
| `WEBAUTHN_RP_ID` | prod | Passkey relying party = **hostname** of `PUBLIC_ORIGIN` |
| `WEBAUTHN_ORIGIN` | prod | Full origin (scheme + host) users use |
| `WEBAUTHN_RP_NAME` | no | Display name |
| `DAILY_SPEND_CAP_CENTS` | no | Per-user daily spend guard (default `500`) |
| `NODE_ENV=production` | prod | Secure cookies |
| Canton / payer (production) | prod | `NETWORK=devnet`, `CANTON_*`, `X402_PAYER_*` on gateway — see `gateway/.env.example`; `GET /gateway/health` reports `payment: "canton"` |

#### Merchant API

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` | no | Listen port (default `8787`) |
| `FACILITATOR_URL` | prod | Base URL of real facilitator (no trailing slash) |
| `MERCHANT_PARTY_ID` | prod | Single ChainSafe DevNet payee party for all tools |
| `DEMO_MODE` | local | When `1`, or when `FACILITATOR_URL` is unset: in-process facilitator + `/demo/sign` |
| `HOST` | containers | `0.0.0.0` to accept traffic |

Production merchant: **`FACILITATOR_URL` set**, **`DEMO_MODE=0`**. Production gateway: set **`X402_PAYER_PARTY_ID`** + **`X402_PAYER_PRIVATE_KEY`** and Canton OAuth vars (or `PAYMENT_BACKEND=canton`); gateway signs with `CantonX402Payer` instead of `/demo/sign`.

#### Not exposed in production

| Route | When |
| --- | --- |
| `POST /demo/sign` | `api` demo mode only |
| In-process `/facilitator` | `api` demo mode only |

### Identity

**Google OAuth** (optional if `ALLOW_DEV_LOGIN=1`):

- Authorized JavaScript origins: `PUBLIC_ORIGIN`
- Redirect URI: `{PUBLIC_ORIGIN}/gateway/auth/google/callback`

**WebAuthn:**

- `WEBAUTHN_RP_ID` must equal the host part of the URL in the address bar (no port).
- `WEBAUTHN_ORIGIN` must match scheme + host (+ port in dev).

### Build (monorepo root)

Node from repo `.nvmrc`. Install and build workspace packages the example imports:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @chainsafe/x402-core --filter @chainsafe/x402-client --filter @chainsafe/x402-express --filter @chainsafe/x402-server-sdk build
corepack pnpm --filter @chainsafe/x402-example-one-job-catalog build
```

**UI artifact for production:**

```bash
corepack pnpm --filter @chainsafe/x402-example-one-job-web build
# static files: examples/one-job-apis/web/dist
```

Serve `dist` from the gateway (or your edge) at `/` with `/gateway` and `/api` routed as above.

**Start commands:**

```bash
corepack pnpm --filter @chainsafe/x402-example-one-job-api start
corepack pnpm --filter @chainsafe/x402-example-one-job-gateway start
```

(`dev` scripts use `tsx watch` for local work.)

### Health checks

| Endpoint | Service |
| --- | --- |
| `GET /health` on merchant | Liveness |
| `GET /gateway/health` (if exposed) or session bootstrap | Gateway |

Confirm a tool returns **402** without payment:

```bash
curl -sS -X POST "$MERCHANT_URL/v1/hash.sha256" \
  -H 'content-type: application/json' \
  -d '{"text":"hello"}' -D - | head
```

### Persistence

Gateway stores users, passkeys, prepaid quota in **`gateway/data/store.json`**. Ephemeral container filesystem loses accounts on redeploy unless you mount a volume or replace the store (out of scope for this example).

### Tests (CI / laptop)

```bash
corepack pnpm --filter @chainsafe/x402-example-one-job-api test
```

Tests assume **demo-mode** merchant wiring unless you add integration tests against DevNet.

---

## Local development (three processes)

From monorepo root (JS build is enough if DTS fails locally):

```bash
corepack pnpm install
corepack pnpm --filter @chainsafe/x402-core --filter @chainsafe/x402-client --filter @chainsafe/x402-express exec tsup --no-dts
```

Three terminals:

```bash
corepack pnpm --filter @chainsafe/x402-example-one-job-api dev
cp examples/one-job-apis/gateway/.env.example examples/one-job-apis/gateway/.env
# Google OAuth and/or ALLOW_DEV_LOGIN=1
corepack pnpm --filter @chainsafe/x402-example-one-job-gateway dev
corepack pnpm --filter @chainsafe/x402-example-one-job-web dev
```

Open http://localhost:5180 (`?presenter=1` for a wider layout). Flow: **Enter demo** → **Enable fingerprint** → run a job (e.g. `hash.sha256`).

Vite proxies `/api` → `:8787`, `/gateway` → `:8790`.

### Demo mode vs production (local default = demo)

| Piece | Demo (default) | Production |
| --- | --- | --- |
| WebAuthn, sessions, OAuth | Real | Real |
| `paymentRequired` + headers | Real | Real |
| Facilitator | In-process on merchant | `FACILITATOR_URL` |
| Gateway signing | `demo` → merchant `/demo/sign` | `canton` → `CantonX402Payer` |
| Each job / agent step | Full `POST /v1/{tool}` 402 chain | Same |
| Prepaid pack | Skips passkey only; still full x402 per call | Same |

Check **`GET /gateway/health`** (`payment`) and **`GET /api/health`** (`demoMode`). Stand-in settlements are labeled in traces when `demoMode` / `receipt.demo` is true.

---

## Package layout

| Path | Role |
| --- | --- |
| `catalog/` | Tool ids, prices, metadata (`live: true` for all in this build) |
| `api/` | Express merchant, handlers, `FacilitatorClient` (`FACILITATOR_URL` or in-process demo) |
| `gateway/` | Auth, WebAuthn, caps, payer integration, pay proxy to merchant |
| `web/` | React UI, wire trace, till, quota shelf |
| `docs/DEPLOY-GCP.md` | Legacy GCP notes; **use this README** for the hosting seam |

---

## Quick validation path

1. `hash.sha256`: unpaid **402**, then pay path, then digest in body.
2. Gateway signed-in user: **Place finger** → gateway completes merchant call → receipt in UI.
3. Till: open **Till** pane with gateway running — SSE should connect on `/gateway/till/stream` (via dev proxy).

For infra handoff questions, start with **Infrastructure seam** above, `api/.env.example`, and `gateway/.env.example`.