// Credit bureau — the x402 MERCHANT in the mortgage demo.
//
// Sells one synthetic credit report per pull. `GET /v1/credit-score?subject=…` is
// gated by @chainsafe/x402-express `paymentRequired()`: without a valid `PAYMENT-SIGNATURE`
// it answers 402 with two ways to pay, 0.05 CC or 0.05 USDCx; with one, it verifies +
// settles via the Canton facilitator and returns the report. The score is deterministic from the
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
// Priced in each asset's own units, because that is what a human sets. The wire
// is atomic units, so this app converts before quoting. Nothing converts one
// price into the other: each is what the bureau asks in that asset.
const PRICE_CC = process.env.PRICE_CC ?? "0.05";
const PRICE_USDCX = process.env.PRICE_USDCX ?? "0.05";
const PORT = Number(process.env.BUREAU_PORT ?? 4001);
const FACILITATOR_URL = process.env.FACILITATOR_URL;
const FACILITATOR_API_KEY = process.env.FACILITATOR_API_KEY;

if (!BUREAU_PARTY || !FACILITATOR_URL) {
  throw new Error(
    "credit-bureau: set BUREAU_PARTY and FACILITATOR_URL (see examples/mortgage/.env.example).",
  );
}

/** A price in an asset's units, as the atomic amount the middleware quotes. */
function atomicPrice(price: string, name: string): string {
  const atomic = ledgerToAtomic(price, WIRE_DECIMALS);
  if (atomic === null) {
    throw new Error(`credit-bureau: ${name} "${price}" is not a decimal amount (≤10 places).`);
  }
  return atomic.toString();
}

// The ways to pay, each named by its instrument id: Canton Coin first, then
// USDCx. The payer pays the first one it can, so the order is the bureau's
// preference. The middleware reads the rest from the facilitator's
// GET /v2/supported: each instrument's registry admin and the synchronizer to
// settle on. So the bureau keeps no copy of either, and a DevNet reset, which
// rotates them, needs no change here. A facilitator that doesn't serve USDCx
// leaves it out of the 402, and onQuoteError below says so.
const ACCEPTS = [
  { asset: "Amulet", amount: atomicPrice(PRICE_CC, "PRICE_CC") },
  { asset: "USDCx", amount: atomicPrice(PRICE_USDCX, "PRICE_USDCX") },
];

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

// Each way to pay the facilitator can't quote is logged once, not on every 402.
const droppedOffers = new Set<string>();

// Gate the credit-score endpoint behind a payment in CC or USDCx, settled on Canton.
app.use(
  "/v1/credit-score",
  paymentRequired({
    facilitator,
    settle: true,
    requirements: {
      network: NETWORK_ID,
      payTo: BUREAU_PARTY,
      description: "Credit-score pull",
      accepts: ACCEPTS,
    },
    onQuoteError: (err) => {
      if (droppedOffers.has(err.message)) return;
      droppedOffers.add(err.message);
      console.warn(`[credit-bureau] left out of the 402: ${err.message}`);
    },
  }),
);

app.get("/v1/credit-score", (req, res) => {
  const subject = String(req.query.subject ?? "").trim();
  if (!subject) {
    res.status(400).json({ error: "subject query param is required" });
    return;
  }
  // The offer the payer paid, as the facilitator verified it: its asset ("CC"
  // or "USDCx") and the amount transferred.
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
  console.log(`[credit-bureau] listening on :${PORT} — network=${NETWORK}, price=${PRICE_CC} CC or ${PRICE_USDCX} USDCx, payTo=${BUREAU_PARTY}`);
});
