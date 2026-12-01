// Mortgage-application backend.
//
// Receives a home-mortgage application from the UI, underwrites it by pulling the
// applicant's credit score from the bureau — an x402-paid, server-to-server call
// settled on Canton, in Canton Coin or USDCx (PAYMENT_ASSET) — via the auto-paying
// fetch, then applies a simple lending policy and returns the decision plus the
// on-chain payment receipt.
//
// The UI → backend leg is a normal web request; only the backend → bureau leg is paid.
//
// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";
loadEnv({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });

import express from "express";
import {
  WIRE_DECIMALS,
  assetSymbol,
  atomicToLedger,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  type InstrumentId,
} from "@chainsafe/x402-core";

import { buildPayer, PaymentFailed, type PaidCall, type Payer } from "./payer.js";

// ─── Config ────────────────────────────────────────────────────────────────
const PORT = Number(process.env.MORTGAGE_BACKEND_PORT ?? 4002);
const BUREAU_URL = (process.env.BUREAU_URL ?? "http://localhost:4001").replace(/\/$/, "");
const APPROVE_MIN_SCORE = Number(process.env.APPROVE_MIN_SCORE ?? 700);
const MAX_LOAN = Number(process.env.MAX_LOAN ?? 2_000_000);
const MAX_LTV = Number(process.env.MAX_LTV ?? 0.9);

/** Mask an SSN for display/logging: 123-45-6789 → ***-**-6789. */
function maskSsn(ssn: string): string {
  const digits = ssn.replace(/\D/g, "");
  return digits.length >= 4 ? `***-**-${digits.slice(-4)}` : "***";
}

interface CreditReport {
  subject: string;
  score: number;
  band: string;
  factors: string[];
  reportId: string;
  asOf: string;
}

/** The parts of a 402 offer that decide whether this payer can pay it. */
interface Offer {
  network?: string;
  extra?: { instrumentId?: InstrumentId };
}

/**
 * Why a 402 came back unpaid: none of the bureau's offers was one this payer
 * supports. The offers are read from PAYMENT-REQUIRED, or from the body when it
 * carries them.
 */
function noOfferReason(res: Response, body: string, payer: Payer): string {
  let offers: Offer[] = [];
  const header = res.headers.get("PAYMENT-REQUIRED");
  try {
    const accepts: unknown = header
      ? decodePaymentRequiredHeader(header).accepts
      : (JSON.parse(body) as { accepts?: unknown }).accepts;
    if (Array.isArray(accepts)) offers = accepts as Offer[];
  } catch {
    // No readable offer; say so below.
  }
  const { instrument, network } = payer;
  const sameId = offers.filter((o) => o?.extra?.instrumentId?.id === instrument.id);
  if (sameId.length === 0) {
    const ids = offers.map((o) => o?.extra?.instrumentId?.id).filter((id): id is string => typeof id === "string");
    return `the bureau does not offer ${instrument.id} (it offers ${ids.join(", ") || "nothing readable"})`;
  }
  const otherNetwork = sameId.find((o) => o.network !== network);
  if (otherNetwork) {
    return `the bureau's ${instrument.id} offer is on ${otherNetwork.network}, and this backend pays on ${network}`;
  }
  const otherAdmin = sameId.find((o) => o.extra?.instrumentId?.admin !== instrument.admin);
  if (otherAdmin) {
    return `the bureau's ${instrument.id} offer is admin ${otherAdmin.extra?.instrumentId?.admin}, not ${instrument.admin}`;
  }
  return `the bureau's ${instrument.id} offer is not one this backend can pay`;
}

// ─── Server ──────────────────────────────────────────────────────────────────
async function main() {
  // Build the paying fetch once (connects to the participant Ledger API).
  const payer = await buildPayer();

  const app = express();
  app.use(express.json());

  // Permissive CORS so the separately-served UI (docker) can call this directly.
  app.use((req, res, next) => {
    res.set("Access-Control-Allow-Origin", process.env.UI_ORIGIN ?? "*");
    res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "content-type");
    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => res.json({ ok: true, service: "mortgage-backend" }));

  app.post("/apply", async (req, res) => {
    const { name, ssn, income, propertyPrice, loanAmount, downPayment, termYears } = req.body ?? {};
    // The credit pull is keyed on the applicant's SSN — the bureau's lookup id.
    const subject = String(ssn ?? "").trim();
    const price = Number(propertyPrice);
    const loan = Number(loanAmount);
    if (!subject || !Number.isFinite(price) || price <= 0 || !Number.isFinite(loan) || loan <= 0) {
      res.status(400).json({ error: "ssn, propertyPrice and loanAmount are required" });
      return;
    }

    // Pay-per-pull credit check (x402 → Canton). createX402Fetch handles the 402.
    const asset = assetSymbol(payer.instrument);
    console.log(`[mortgage-backend] applicant "${name}" (ssn ${maskSsn(subject)}) — pulling credit score (paying in ${asset})…`);
    let call: PaidCall;
    try {
      call = await payer.pay(`${BUREAU_URL}/v1/credit-score?subject=${encodeURIComponent(subject)}`);
    } catch (err) {
      console.error("[mortgage-backend] credit pull failed:", err);
      if (err instanceof PaymentFailed) {
        res.status(502).json({ error: err.message });
        return;
      }
      res.status(502).json({ error: "credit bureau unreachable", details: String(err) });
      return;
    }
    const { response: creditRes, paid } = call;
    if (!creditRes.ok) {
      const body = await creditRes.text();
      // A refused payment answers 402 with the facilitator's own rejection:
      // `error` is the code (verify's invalidReason, or settle's errorReason)
      // and `details` the sentence behind it, both from @chainsafe/x402-express.
      // They sit AFTER the long `accepts[]`, so truncating the raw body loses
      // exactly the part worth reading. Parse them out, and fold them into
      // `error` — the one field the UI renders (mortgage-ui App.tsx), so a
      // rejection says why on the screen rather than only in a curl.
      let reason: string | undefined;
      let detail: string | undefined;
      try {
        ({ error: reason, details: detail } = JSON.parse(body) as { error?: string; details?: string });
      } catch {
        // Not JSON — nothing to pull out; `body` below still carries it.
      }
      // A 402 this backend did not pay: no offer was one it can pay.
      if (creditRes.status === 402 && !paid) {
        reason = noOfferReason(creditRes, body, payer);
        detail = undefined;
      }
      res.status(502).json({
        error: [`credit bureau returned ${creditRes.status}`, reason, detail].filter(Boolean).join(": "),
        reason,
        details: detail,
        body: body.slice(0, 2000),
      });
      return;
    }

    const report = (await creditRes.json()) as CreditReport;
    // The bureau's settle answer; its `transaction` is the Canton update id.
    const receipt = creditRes.headers.get("PAYMENT-RESPONSE");
    const settled = receipt ? decodePaymentResponseHeader(receipt) : undefined;
    const updateId = settled?.success ? settled.transaction : null;
    // What this backend signed: the offer it paid, in its asset's units.
    const amount = paid ? atomicToLedger(paid.amount, WIRE_DECIMALS) : null;
    console.log(`[mortgage-backend] score=${report.score} (${report.band}) — paid ${amount ?? "?"} ${asset}, settled ${updateId ?? "(no receipt)"}`);

    // Lending policy.
    const ltv = loan / price;
    const reasons: string[] = [];
    if (report.score < APPROVE_MIN_SCORE) reasons.push(`credit score ${report.score} below ${APPROVE_MIN_SCORE}`);
    if (loan > MAX_LOAN) reasons.push(`loan ${loan} exceeds cap ${MAX_LOAN}`);
    if (ltv > MAX_LTV) reasons.push(`LTV ${(ltv * 100).toFixed(1)}% exceeds ${(MAX_LTV * 100).toFixed(0)}%`);
    const approved = reasons.length === 0;

    res.json({
      decision: approved ? "APPROVED" : "DECLINED",
      reasons,
      applicant: { name, income, propertyPrice: price, loanAmount: loan, downPayment, termYears },
      ltv: Number(ltv.toFixed(4)),
      credit: { subject: maskSsn(subject), score: report.score, band: report.band, factors: report.factors, reportId: report.reportId, asOf: report.asOf },
      payment: { asset, amount, updateId, settled: Boolean(updateId) },
    });
  });

  app.listen(PORT, () => {
    console.log(`[mortgage-backend] listening on :${PORT} — bureau=${BUREAU_URL}, policy: score≥${APPROVE_MIN_SCORE}, loan≤${MAX_LOAN}, LTV≤${MAX_LTV}`);
  });
}

main().catch((err) => {
  console.error("[mortgage-backend] failed to start:", err);
  process.exit(1);
});
