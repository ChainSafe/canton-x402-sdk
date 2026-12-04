// SPDX-License-Identifier: Apache-2.0

import { createApp, listen } from "./app.ts";
import { HOST, PORT } from "./config.ts";

const app = createApp(PORT);

listen(app, PORT, HOST)
  .then(() => {
    console.log(`[one-job] http://${HOST}:${PORT}`);
  })
  .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
