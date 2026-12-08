/**
 * Stands in for `codecast-computer --messages-service` in service.test.ts:
 * serves the archive at IMSG_MESSAGES_DIR on IMSG_SOCKET the way the helper's
 * nested `imsg serve` does, as the helper's client.
 */
import { localBackend } from "@platform/imsg/messages";
import { serveMessages } from "@platform/imsg/service";

process.env.IMSG_CLIENT = "sh.codecast.computer";
const service = serveMessages({ socketPath: process.env.IMSG_SOCKET!, backend: localBackend() });
process.on("SIGTERM", () => {
  service.stop();
  process.exit(0);
});
