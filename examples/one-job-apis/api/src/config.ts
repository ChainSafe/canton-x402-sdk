// SPDX-License-Identifier: Apache-2.0

import type { NetworkId } from "@chainsafe/x402-core";
import { LOCALNET_NETWORK } from "@chainsafe/x402-core";

export const HOST = process.env.HOST?.trim() || "127.0.0.1";
export const PORT = Number(process.env.PORT ?? 8787);

/** In-process facilitator + stand-in sign when unset FACILITATOR_URL or DEMO_MODE=1. */
export function demoMode(): boolean {
  if (process.env.DEMO_MODE === "1") return true;
  if (process.env.DEMO_MODE === "0") return false;
  return !process.env.FACILITATOR_URL?.trim();
}

export const FACILITATOR_URL = process.env.FACILITATOR_URL?.trim().replace(/\/$/, "");

export const MERCHANT_PARTY_ID =
  process.env.MERCHANT_PARTY_ID?.trim() || "one-job::1220demo";

export const NETWORK = (process.env.NETWORK_ID?.trim() || LOCALNET_NETWORK) as NetworkId;

export function facilitatorClientBaseUrl(listenPort: number): string {
  if (demoMode()) return `http://127.0.0.1:${listenPort}/facilitator`;
  if (!FACILITATOR_URL) throw new Error("one-job api: FACILITATOR_URL is required when DEMO_MODE=0");
  return FACILITATOR_URL;
}