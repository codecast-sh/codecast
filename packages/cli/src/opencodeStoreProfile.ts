// The profile of a session a watcher found in an OpenCode profile's own store (a `/new` inside a profile's TUI):
// recorded on the conversation row, so the server's fork, move and restart rules, the web and the daemon's own resolve
// all answer the same. The daemon loads this module on demand, after a sync pass, only for a session heard from a
// registered profile store. The client-side store check (opencodeProfileLaunch.ts) stays as the fallback.

import { isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { opencodeDbPath, opencodeStoreProfileId, sessionExistsInOpencodeDb } from "./opencodeStorage.js";
import { carriedRow } from "./opencodeProfileLaunch.js";
import { isMissingFunctionError, isAuthError, AuthExpiredError, shouldProbeLifecycleQuery, type SyncService } from "./syncService.js";

/** Conversations whose profile the server has been told, with the profile: a repeat in this daemon's life sends nothing. */
const told = new Map<string, string>();
const MAX_TOLD = 5_000;
// When a server answered that it has no such function (a backend older than this daemon): 0 while believed present.
// Asked again after the same reprobe window the lifecycle query uses, so a deploy is picked up without a restart.
let missingSince = 0;

/** The profile whose store owns the session, or null: the store that holds it, unless the machine's own store holds it
 *  too (a profile seeded with a copy of it), which makes it the machine's (opencodeProfileLaunch.ts's ownerProfile). */
function storeOwner(sessionId: string, store: string | undefined): string | null {
  const profile = opencodeStoreProfileId(sessionId, store);
  if (!profile || !isOpencodeProfileId(profile)) return null;
  return sessionExistsInOpencodeDb(sessionId, opencodeDbPath()) ? null : profile;
}

/** The server's own function refused this call (a thrown "Uncaught Error: ..." that is not an auth failure): asking again
 *  gets the same answer, unlike a network failure, a missing function or a rejected token. */
function isPermanentRefusal(err: unknown): boolean {
  if (err instanceof AuthExpiredError || isAuthError(err) || isMissingFunctionError(err)) return false;
  const message = err instanceof Error ? err.message : String(err ?? "");
  const uncaught = /uncaught (?:convex)?error: ([^\n]*)/i.exec(message);
  return uncaught !== null && !/^unauthorized\b/i.test(uncaught[1]);
}

/** Tell the server which profile a synced session belongs to, when its store is a registered profile's. Never throws:
 *  a refusal, an older server or a network failure leaves the session as it was. A refusal by the server's function
 *  (not an opencode row, not the owner's) is remembered like a success, so it is not sent again. An older server, a
 *  transport failure and an auth failure are tried again by the next pass that touches the session. */
export async function recordOpencodeStoreProfile(
  sessionId: string,
  store: string | undefined,
  conversationId: string | undefined,
  syncService: Pick<SyncService, "recordOpencodeStoreProfile">,
): Promise<void> {
  try {
    if (!conversationId) return;
    if (told.has(conversationId)) return; // before storeOwner: it opens the machine's db
    const profile = storeOwner(sessionId, store);
    if (!profile) return;
    if (!shouldProbeLifecycleQuery(missingSince, Date.now())) return;
    const known = carriedRow(conversationId);
    await syncService.recordOpencodeStoreProfile(conversationId, profile, known?.opencode_profile === profile ? known.opencode_profile_model ?? undefined : undefined);
    missingSince = 0;
    remember(conversationId, profile);
  } catch (err) {
    if (isMissingFunctionError(err)) missingSince = Date.now();
    else if (conversationId && isPermanentRefusal(err)) remember(conversationId, "refused");
  }
}

function remember(conversationId: string, profile: string): void {
  told.delete(conversationId); // re-insert: the oldest entry is the first to go
  told.set(conversationId, profile);
  if (told.size > MAX_TOLD) told.delete(told.keys().next().value as string);
}

/** Tests only: forget what was told and any older-server latch. */
export function resetOpencodeStoreProfileForTests(): void {
  told.clear();
  missingSince = 0;
}
