// Loads the demo's shared env (examples/mortgage/.env) regardless of cwd. Harmless
// if absent (docker-compose passes env directly).
//
// Its own module, imported first by server.ts: ES modules evaluate their imports
// before their own body, so a loadEnv call in server.ts's body would run after
// payer.ts had already read NETWORK and PAYMENT_ASSET at its top level.
//
// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";

loadEnv({ path: fileURLToPath(new URL("../../.env", import.meta.url)) });
