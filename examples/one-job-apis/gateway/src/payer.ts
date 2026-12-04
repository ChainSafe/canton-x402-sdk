// Sponsored x402 payer for gateway-paid merchant calls (DevNet / localnet).
//
// SPDX-License-Identifier: Apache-2.0

import { SDK, type TokenProviderConfig } from "@canton-network/wallet-sdk";
import {
  CantonX402Payer,
  devnetConfig,
  localnetConfig,
  mainnetConfig,
  type CantonNetworkConfig,
} from "@chainsafe/x402-server-sdk";
import { DEVNET_DSO_PARTY, MAINNET_DSO_PARTY, encodePaymentHeader, type CantonPaymentRequirements, type NetworkId } from "@chainsafe/x402-core";
import type { X402Payer } from "@chainsafe/x402-server-sdk";

const NETWORK = (process.env.NETWORK ?? "localnet").toLowerCase();

function req(value: string | undefined, name: string): string {
  if (!value?.trim()) {
    throw new Error(`one-job gateway: ${name} is required for sponsored payments (see gateway/.env.example)`);
  }
  return value.trim();
}

export type PaymentBackend = "demo" | "canton";

/** Demo = merchant POST /demo/sign; canton = CantonX402Payer on this process. */
export function paymentBackend(): PaymentBackend {
  if (process.env.PAYMENT_BACKEND === "demo") return "demo";
  if (process.env.PAYMENT_BACKEND === "canton") return "canton";
  const hasPayer = Boolean(
    process.env.X402_PAYER_PARTY_ID?.trim() && process.env.X402_PAYER_PRIVATE_KEY?.trim(),
  );
  return hasPayer ? "canton" : "demo";
}

function netConfig(): CantonNetworkConfig {
  const ledgerClientUrl = process.env.CANTON_LEDGER_CLIENT_URL;
  if (NETWORK === "devnet") {
    return devnetConfig({ ledgerClientUrl: req(ledgerClientUrl, "CANTON_LEDGER_CLIENT_URL") });
  }
  if (NETWORK === "mainnet") {
    return mainnetConfig({ ledgerClientUrl: req(ledgerClientUrl, "CANTON_LEDGER_CLIENT_URL") });
  }
  return localnetConfig(ledgerClientUrl ? { ledgerClientUrl } : {});
}

function authConfig(net: CantonNetworkConfig): TokenProviderConfig {
  if (NETWORK === "localnet") {
    return {
      method: "self_signed",
      issuer: net.auth.issuer ?? "unsafe-auth",
      credentials: {
        clientId: "ledger-api-user",
        clientSecret: "unsafe",
        scope: net.auth.scope,
        audience: net.auth.audience,
      },
    };
  }
  return {
    method: "client_credentials",
    configUrl: req(process.env.CANTON_OAUTH_CONFIG_URL, "CANTON_OAUTH_CONFIG_URL"),
    credentials: {
      clientId: req(process.env.CANTON_OAUTH_CLIENT_ID, "CANTON_OAUTH_CLIENT_ID"),
      clientSecret: req(process.env.CANTON_OAUTH_CLIENT_SECRET, "CANTON_OAUTH_CLIENT_SECRET"),
      scope: net.auth.scope,
      audience: net.auth.audience,
    },
  };
}

function dsoParty(): string {
  const fromEnv = process.env.DSO_PARTY?.trim();
  if (fromEnv) return fromEnv;
  if (NETWORK === "devnet") return DEVNET_DSO_PARTY;
  if (NETWORK === "mainnet") return MAINNET_DSO_PARTY;
  return req(undefined, "DSO_PARTY");
}

let payerPromise: Promise<X402Payer> | undefined;

async function cantonPayer(): Promise<X402Payer> {
  if (!payerPromise) {
    payerPromise = (async () => {
      const net = netConfig();
      const auth = authConfig(net);
      const registryUrl = req(process.env.CANTON_REGISTRY_URL, "CANTON_REGISTRY_URL");
      const dso = dsoParty();
      const sdk = await SDK.create({
        auth,
        ledgerClientUrl: net.ledgerClientUrl,
        token: { auth, registries: [registryUrl] },
      });
      const partyId = req(process.env.X402_PAYER_PARTY_ID, "X402_PAYER_PARTY_ID");
      console.log(`[one-job-gateway] Canton payer ready — network=${NETWORK}, party=${partyId}`);
      return new CantonX402Payer({
        sdk,
        key: { partyId, privateKey: req(process.env.X402_PAYER_PRIVATE_KEY, "X402_PAYER_PRIVATE_KEY") },
        network: net.network as NetworkId,
        registries: [{ instrumentId: { id: "Amulet", admin: dso }, registryUrl }],
      });
    })();
  }
  return payerPromise;
}

function pickRequirements(body: unknown): CantonPaymentRequirements {
  if (body === null || typeof body !== "object" || !("accepts" in body)) {
    throw new Error("402 body missing accepts.");
  }
  const accepts = (body as { accepts?: unknown }).accepts;
  if (!Array.isArray(accepts) || accepts.length === 0) throw new Error("402 offered no way to pay.");
  return accepts[0] as CantonPaymentRequirements;
}

/** Build PAYMENT-SIGNATURE for a merchant 402 body. */
export async function signPaymentFor402(
  merchantUrl: string,
  unpaidBody: unknown,
): Promise<{ paymentSignature: string; demo: boolean }> {
  if (paymentBackend() === "demo") {
    const signRes = await fetch(`${merchantUrl}/demo/sign`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(unpaidBody),
    });
    const signed = (await signRes.json()) as { paymentSignature: string };
    if (!signRes.ok) throw new Error("Merchant demo/sign failed — is DEMO_MODE enabled on the api?");
    return { paymentSignature: signed.paymentSignature, demo: true };
  }

  const requirements = pickRequirements(unpaidBody);
  const payer = await cantonPayer();
  if (!payer.supports(requirements)) {
    throw new Error("Sponsored payer cannot satisfy the merchant 402 requirements.");
  }
  const payload = await payer.authorize(requirements);
  return { paymentSignature: encodePaymentHeader(payload), demo: false };
}