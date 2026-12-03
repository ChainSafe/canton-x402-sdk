// Builds the x402 payer + an auto-paying fetch for the mortgage backend.
//
// The backend pays the credit bureau per credit-score pull. This wires
// @chainsafe/x402-server-sdk's CantonX402Payer (which prepares + Ed25519-signs a
// Token Standard transfer via @canton-network/wallet-sdk) into `createX402Fetch`, so
// a 402 from the bureau is paid transparently. It pays in one asset, PAYMENT_ASSET:
// Canton Coin (Amulet), or a registry token such as USDCx. Network
// (localnet/devnet/mainnet) and all credentials come from env — see
// examples/mortgage/.env.example.
//
// SPDX-License-Identifier: Apache-2.0

import { SDK, type RegistryAuth, type TokenProviderConfig } from "@canton-network/wallet-sdk";
import {
  CantonX402Payer,
  FacilitatorClient,
  createX402Fetch,
  devnetConfig,
  localnetConfig,
  mainnetConfig,
  type AssetRegistry,
  type CantonNetworkConfig,
} from "@chainsafe/x402-server-sdk";
import {
  AMULET_INSTRUMENT_ID,
  DEVNET_DSO_PARTY,
  EXACT_SCHEME_ID,
  MAINNET_DSO_PARTY,
  selectCantonDeployments,
  type CantonPaymentRequirements,
  type InstrumentId,
  type NetworkId,
} from "@chainsafe/x402-core";

const NETWORK = (process.env.NETWORK ?? "localnet").toLowerCase();

/** Require an env var, with a clear error naming what's missing. */
function req(value: string | undefined, name: string): string {
  if (!value || !value.trim()) {
    throw new Error(`mortgage-backend: ${name} is required for NETWORK=${NETWORK} (see examples/mortgage/.env.example)`);
  }
  return value.trim();
}

/**
 * Optional OAuth audience/scope override. devnetConfig/mainnetConfig default the audience
 * to the generic Canton one (`https://canton.network.global`); an IdP whose tenant registers
 * a DIFFERENT API identifier — the value the participant/scan-proxy validate `aud` against —
 * needs it overridden here, or the token request 403s with "Service not enabled within
 * domain". Unset ⇒ keep the SDK default.
 */
function authOverride(): { auth: { audience: string; scope: string } } | undefined {
  const audience = process.env.CANTON_OAUTH_AUDIENCE?.trim();
  if (!audience) return undefined;
  return { auth: { audience, scope: process.env.CANTON_OAUTH_SCOPE?.trim() ?? "" } };
}

/**
 * Optional network-id override; unset ⇒ the SDK's default for NETWORK. Must match
 * the bureau's advertised `network`, or `supports()` rejects the 402 and the
 * payment silently doesn't happen. A DevNet reset does not require this — the id
 * is a registered name, not a fingerprint — but DSO_PARTY does change.
 */
function networkOverride(): { network: NetworkId } | undefined {
  const network = process.env.NETWORK_ID?.trim();
  return network ? { network: network as NetworkId } : undefined;
}

/** The Canton connection preset for the chosen network. */
function netConfig(): CantonNetworkConfig {
  const ledgerClientUrl = process.env.LEDGER_CLIENT_URL;
  if (NETWORK === "devnet")
    return devnetConfig({ ledgerClientUrl: req(ledgerClientUrl, "LEDGER_CLIENT_URL"), ...networkOverride(), ...authOverride() });
  if (NETWORK === "mainnet")
    return mainnetConfig({ ledgerClientUrl: req(ledgerClientUrl, "LEDGER_CLIENT_URL"), ...networkOverride(), ...authOverride() });
  return localnetConfig({
    ...networkOverride(),
    ...(ledgerClientUrl ? { ledgerClientUrl } : {}),
  });
}

/** The wallet-sdk auth config: unsafe self-signed on LocalNet, OAuth2 elsewhere. */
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

/** DSO party (Amulet asset admin) — defaulted per network; LocalNet passes it. */
function dsoParty(): string {
  const fromEnv = process.env.DSO_PARTY?.trim();
  if (fromEnv) return fromEnv;
  if (NETWORK === "devnet") return DEVNET_DSO_PARTY;
  if (NETWORK === "mainnet") return MAINNET_DSO_PARTY;
  return req(undefined, "DSO_PARTY");
}

/** The asset to pay in, by instrument id as the facilitator lists it. Unset ⇒ Canton Coin. */
const PAYMENT_ASSET = process.env.PAYMENT_ASSET?.trim() || AMULET_INSTRUMENT_ID;

/**
 * DA's Registry Utility on each network that has one: the registry of USDCx and
 * of other tokens issued through it. Each registrar's registry is under it, at
 * /api/token-standard/v0/registrars/<admin>. A token on any other registry
 * needs PAYMENT_ASSET_REGISTRY_URL.
 */
const DA_UTILITY: Record<string, string> = {
  devnet: "https://api.utilities.digitalasset-dev.com",
  mainnet: "https://api.utilities.digitalasset.com",
};

/**
 * The admin the facilitator serves `asset` under on `network`, read from its
 * GET /v2/supported, as the bureau reads it. The payer then pays in the
 * instrument the facilitator settles.
 */
async function servedAdmin(asset: string, network: NetworkId): Promise<string> {
  const url = process.env.FACILITATOR_URL?.trim();
  if (!url) {
    throw new Error(
      `mortgage-backend: set PAYMENT_ASSET_ADMIN, or FACILITATOR_URL to read ${asset}'s admin from (see examples/mortgage/.env.example)`,
    );
  }
  try {
    const supported = await new FacilitatorClient(url).supported();
    const admins = new Set(
      selectCantonDeployments(supported, { schemes: [EXACT_SCHEME_ID], networks: [network], instruments: [asset] }).map(
        (terms) => terms.extra.instrumentId.admin,
      ),
    );
    // The bureau quotes by instrument id alone, so it can't quote an id served
    // under two admins either: pinning one here wouldn't make a pull go through.
    if (admins.size !== 1) {
      throw new Error(`it serves ${asset} under ${admins.size} admins, and the bureau quotes by id, so this example can't pay in it`);
    }
    return [...admins][0];
  } catch (err) {
    throw new Error(`mortgage-backend: reading ${asset}'s admin from ${url}: ${describe(err)}`, { cause: err });
  }
}

/**
 * The instrument to pay in and the Token Standard registry that routes its transfer,
 * with the auth that registry takes.
 */
async function assetRegistry(
  ledgerAuth: TokenProviderConfig,
  network: NetworkId,
): Promise<AssetRegistry & { auth: RegistryAuth }> {
  if (PAYMENT_ASSET === AMULET_INSTRUMENT_ID) {
    // The validator's scan-proxy, which takes the same token as the ledger.
    return {
      instrumentId: { id: AMULET_INSTRUMENT_ID, admin: dsoParty() },
      registryUrl: req(process.env.AMULET_REGISTRY_URL, "AMULET_REGISTRY_URL"),
      auth: ledgerAuth,
    };
  }
  const admin = process.env.PAYMENT_ASSET_ADMIN?.trim() || (await servedAdmin(PAYMENT_ASSET, network));
  const utility = DA_UTILITY[NETWORK];
  const registryUrl =
    process.env.PAYMENT_ASSET_REGISTRY_URL?.trim() ||
    (utility
      ? `${utility}/api/token-standard/v0/registrars/${encodeURIComponent(admin)}`
      : req(undefined, "PAYMENT_ASSET_REGISTRY_URL"));
  // A token registry's metadata and transfer factory are public (DA's are).
  // Sending it nothing keeps the participant's token from going to a third party.
  return { instrumentId: { id: PAYMENT_ASSET, admin }, registryUrl, auth: "none" };
}

/**
 * An error as one line. A registry's HTTP error reaches here as its parsed JSON
 * body, not as an Error, so String() alone would print "[object Object]".
 */
function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const { error, message } = err as { error?: unknown; message?: unknown };
    if (typeof error === "string") return error;
    if (typeof message === "string") return message;
    return JSON.stringify(err);
  }
  return String(err);
}

/** Thrown when the bureau offered the asset but the payment could not be built or signed. */
export class PaymentFailed extends Error {}

/** One paid call: the bureau's answer, and the offer this backend paid, if it paid one. */
export interface PaidCall {
  response: Response;
  paid?: CantonPaymentRequirements;
}

export interface Payer {
  /** The instrument this backend pays in. */
  instrument: InstrumentId;
  /** The network it pays on: an offer for any other is not one it can pay. */
  network: NetworkId;
  /** Fetch `url`, paying its 402 in `instrument`. */
  pay(url: string): Promise<PaidCall>;
}

/**
 * Construct the payer and return a paying fetch. Called once at startup
 * (SDK.create is async and connects to the participant's Ledger API).
 */
export async function buildPayer(): Promise<Payer> {
  const net = netConfig();
  const auth = authConfig(net);
  const asset = PAYMENT_ASSET;
  const { auth: registryAuth, ...registry } = await assetRegistry(auth, net.network);

  // Only the chosen asset's registry. The payer then supports only that
  // instrument, so it pays the bureau's offer in it and no other.
  const sdk = await SDK.create({
    auth,
    ledgerClientUrl: net.ledgerClientUrl,
    token: { auth, registries: [registry.registryUrl], registryAuth },
  });

  const payer = new CantonX402Payer({
    sdk,
    key: {
      partyId: req(process.env.PAYER_PARTY_ID, "PAYER_PARTY_ID"),
      privateKey: req(process.env.PAYER_PRIVATE_KEY, "PAYER_PRIVATE_KEY"),
    },
    network: net.network,
    registries: [registry],
  });

  console.log(`[mortgage-backend] payer ready — network=${NETWORK}, asset=${asset}, party=${process.env.PAYER_PARTY_ID}`);
  return {
    instrument: registry.instrumentId,
    network: net.network,
    async pay(url) {
      // A fetch per call, so the offer it records is this call's and not a
      // concurrent request's.
      let paid: CantonPaymentRequirements | undefined;
      const fetchPaying = createX402Fetch({
        supports: (requirements) => payer.supports(requirements),
        async authorize(requirements, context) {
          paid = requirements;
          try {
            return await payer.authorize(requirements, context);
          } catch (err) {
            // E.g. the payer holds too little of the asset.
            throw new PaymentFailed(`paying in ${asset} failed: ${describe(err)}`, { cause: err });
          }
        },
      });
      const response = await fetchPaying(url);
      return { response, paid };
    },
  };
}
