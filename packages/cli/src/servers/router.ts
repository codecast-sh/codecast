// The router the daemon runs on, and the one question the rest of the CLI asks of it: which server holds a
// conversation. A leaf on purpose: jsonlGenerator.ts is in the worker runtime's import closure, and the
// closure test keeps the daemon's sync, auth and token-healing modules out of it, which servers/boot.ts imports.
import type { RoutedSync } from "./routedSync.js";
import { DEFAULT_SERVER, ServerConfigError } from "./rules.js";
import { noSiteMessage } from "./site.js";

export const router: { current: RoutedSync | null } = { current: null };

/** The site URL and token to reach a conversation's own server: `fallback` (the default's) unless the conversation was synced to an extra server. */
export async function credsFor<T extends { siteUrl: string | null; apiToken: string | null }>(conversationId: string, fallback: T): Promise<T> {
  const current = router.current;
  const name = current?.ledger.serverOf(conversationId);
  if (!current || !name || name === DEFAULT_SERVER) return fallback;
  const lane = current.laneEntry(name);
  const token = lane?.token();
  if (!lane || !token) throw new ServerConfigError(`this machine is not signed in to server ${name}, which holds this session: run cast server login ${name}`);
  if (!lane.site) throw new ServerConfigError(noSiteMessage(name, lane.url));
  return { ...fallback, siteUrl: lane.site, apiToken: token };
}
