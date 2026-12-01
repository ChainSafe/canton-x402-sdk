// Credit bureau — the x402 MERCHANT in the mortgage demo.
//
// Sells one synthetic credit report per pull. `GET /v1/credit-score?subject=…` is
// gated by @chainsafe/x402-express `paymentRequired()`: without a valid `PAYMENT-SIGNATURE`
// it answers 402 with the price (PRICE in PAYMENT_ASSET, 0.05 CC by default); with one, it
// verifies + settles via the Canton facilitator and returns the report. The score is deterministic from the
// subject id, so the demo is reproducible with no external data source.
//
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";
// Load the demo's shared env (examples/mortgage/.env) regardless of cwd. Harmless
// if absent (docker-compose passes env directly).
loadEnv({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

import express from "express";
import { FacilitatorClient } from "@chainsafe/x402-client";
import { paymentRequired } from "@chainsafe/x402-express";
import {
  atomicToLedger,
  ledgerToAtomic,
  WIRE_DECIMALS,
  DEVNET_NETWORK,
  LOCALNET_NETWORK,
  MAINNET_NETWORK,
} from "@chainsafe/x402-core";

// ─── Config ────────────────────────────────────────────────────────────────
const NETWORK = (process.env.NETWORK ?? "localnet").toLowerCase();

/** The registered network id for the chosen network. */
function defaultNetworkId(): string {
  if (NETWORK === "devnet") return DEVNET_NETWORK;
  if (NETWORK === "mainnet") return MAINNET_NETWORK;
  return LOCALNET_NETWORK;
}
const NETWORK_ID = process.env.NETWORK_ID?.trim() || defaultNetworkId();
const BUREAU_PARTY = process.env.BUREAU_PARTY;
// The asset the bureau is paid in, by instrument id as the facilitator lists it
// (Amulet for Canton Coin, USDCx, …), and the price in that asset's units,
// because that is what a human sets. The wire is atomic units, so this app
// converts before quoting.
const PAYMENT_ASSET = process.env.PAYMENT_ASSET?.trim() || "Amulet";
const PRICE = process.env.PRICE ?? "0.05";
const PORT = Number(process.env.BUREAU_PORT ?? 4001);
const FACILITATOR_URL = process.env.FACILITATOR_URL;
const FACILITATOR_API_KEY = process.env.FACILITATOR_API_KEY;

if (!BUREAU_PARTY || !FACILITATOR_URL) {
  throw new Error(
    "credit-bureau: set BUREAU_PARTY and FACILITATOR_URL (see examples/mortgage/.env.example).",
  );
}

// The asset is named by its instrument id. The middleware reads the rest from
// the facilitator's GET /v2/supported: the instrument's registry admin and the
// synchronizer to settle on. So the bureau keeps no copy of either, a DevNet
// reset, which rotates them, needs no change here, and any asset the
// facilitator serves needs no code. One it doesn't serve can't be quoted: the
// 402 becomes a 500 whose details say which assets it does serve.
const PRICE_ATOMIC = ledgerToAtomic(PRICE, WIRE_DECIMALS);
if (PRICE_ATOMIC === null) {
  throw new Error(`credit-bureau: PRICE "${PRICE}" is not a decimal amount (≤10 places).`);
}

const facilitator = new FacilitatorClient(
  FACILITATOR_URL,
  FACILITATOR_API_KEY ? { apiKey: FACILITATOR_API_KEY } : {},
);

// ─── Synthetic, deterministic credit report ──────────────────────────────────
function creditReport(subject: string) {
  const digest = createHash("sha256").update(subject).digest();
  const score = 300 + (digest.readUInt32BE(0) % 551); // 300–850
  const band =
    score >= 800 ? "Exceptional"
    : score >= 740 ? "Very Good"
    : score >= 670 ? "Good"
    : score >= 580 ? "Fair"
    : "Poor";
  const factors =
    score >= 740
      ? ["low credit utilization", "no recent delinquencies", "long credit history"]
      : score >= 670
        ? ["moderate utilization", "no delinquencies in 24mo"]
        : ["high utilization", "limited credit history"];
  return {
    subject,
    score,
    band,
    factors,
    reportId: `rpt_${digest.toString("hex").slice(0, 16)}`,
    asOf: new Date().toISOString().slice(0, 10),
  };
}

// ─── Server ──────────────────────────────────────────────────────────────────
const app = express();
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "credit-bureau", network: NETWORK });
});

// Gate the credit-score endpoint behind a payment in PAYMENT_ASSET, settled on Canton.
app.use(
  "/v1/credit-score",
  paymentRequired({
    facilitator,
    settle: true,
    requirements: {
      network: NETWORK_ID,
      payTo: BUREAU_PARTY,
      description: "Credit-score pull",
      accepts: [{ asset: PAYMENT_ASSET, amount: PRICE_ATOMIC.toString() }],
    },
  }),
);

app.get("/v1/credit-score", (req, res) => {
  const subject = String(req.query.subject ?? "").trim();
  if (!subject) {
    res.status(400).json({ error: "subject query param is required" });
    return;
  }
  // The offer the payer paid, as the facilitator verified it: its asset (the
  // symbol, "CC" for Canton Coin) and the amount transferred.
  const paid = req.x402?.requirements;
  const cost = paid ? `${atomicToLedger(paid.amount, WIRE_DECIMALS)} ${paid.asset}` : undefined;
  res.json({ ...creditReport(subject), payer: req.x402?.payer, cost });
});

// The x402 `PAYMENT-SIGNATURE` header carries the whole Canton payload (the gzipped
// prepared tx with its disclosed contracts), about 10 KB: much of Node's default
// 16 KB limit, which covers all of a request's headers together. So create the
// server with a generous maxHeaderSize, or a paid request with a few more
// headers is rejected with 431.
createServer({ maxHeaderSize: 4 * 1024 * 1024 }, app).listen(PORT, () => {
  console.log(`[credit-bureau] listening on :${PORT} — network=${NETWORK}, price=${PRICE} ${PAYMENT_ASSET}, payTo=${BUREAU_PARTY}`);
});
