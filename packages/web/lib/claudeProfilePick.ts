import { claudeProfileRowsOffered } from "@codecast/shared/contracts/claudeProfileLook";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { DispatchNotWiredError, isRefusedDispatchError } from "../store/mutativeMiddleware";
import { wasDispatchFailureReported } from "./dispatchBinding";
import { useInboxStore, isConvexId } from "../store/inboxStore";

/** What a blank session is set to start under, as the picker names it. */
export type ClaudeProfilePick = { profile: string | null; model: string | null };

/**
 * The new-session picker's Claude provider profile choice. A stub only takes
 * the stamp: its create carries it (createSessionFromStub). A session the
 * server has is reconfigured, and that one command paints the row (convCommand),
 * the catalog model included: a refusal puts back exactly what the row held,
 * whether it comes at once or when the outbox replays a send that timed out.
 * Overlapping picks settle by the engine's lock rules: a refused pick goes
 * back only where no later pick owns the field. `profile: null` is the default
 * account.
 */
export async function commitClaudeProfilePick(opts: {
  conversationId: string;
  next: ClaudeProfilePick;
  notify: (message: string) => void;
}): Promise<void> {
  const { conversationId, next, notify } = opts;
  const store = useInboxStore.getState();
  if (!isConvexId(conversationId)) {
    store.setConversationClaudeProfile(conversationId, next.profile, next.model);
    return;
  }
  try {
    await store.convCommand(conversationId, "reconfigureSession", {
      claude_profile: next.profile,
      model: next.profile ? next.model ?? "default" : "default",
    });
  } catch (err) {
    // A write parked or still being retried will apply on its own: keep the choice.
    if (!isRefusedDispatchError(err)) return;
    // The failure toast says it once, in plain words, when the dispatch bridge has already; the engine's own text never reaches a person.
    if (!wasDispatchFailureReported(err)) notify(err instanceof DispatchNotWiredError ? "Failed to switch profile" : humanizeConvexError(err, "Failed to switch profile"));
  }
}

/**
 * What a machine's profile rows branch on, as one short string: the report's
 * content hash (the daemon rewrites it only when the profile list changes),
 * whether it can launch, and the person's looks. The roster row itself changes
 * with every heartbeat, so a subscriber compares this instead of the row.
 */
export function claudeProfileRowSig(row: { claude_profiles?: { hash?: string; can_launch?: boolean; live_profile?: boolean }; claude_profile_looks?: unknown } | undefined): string {
  if (!row) return "";
  return `${row.claude_profiles?.hash ?? ""}|${row.claude_profiles?.can_launch ? 1 : 0}${row.claude_profiles?.live_profile ? "L" : ""}|${row.claude_profile_looks ? JSON.stringify(row.claude_profile_looks) : ""}`;
}

/** Whether the picker offers profile rows for this session on this machine: the shared answer, with "on the server" read off the id. */
export function profileRowsOffered(
  conversationId: string,
  device: Parameters<typeof claudeProfileRowsOffered>[0],
): boolean {
  return claudeProfileRowsOffered(device, isConvexId(conversationId));
}

/**
 * What the picker shows for a session's provider profile: the rows to switch
 * (`"rows"`), only the profile it already runs on with that profile's models
 * (`"locked"`, a daemon that cannot follow a change: the pill still says what
 * runs, and a model pick inside the profile is allowed), or nothing (null).
 */
export function claudeProfileScopeMode(
  conversationId: string,
  device: Parameters<typeof profileRowsOffered>[1],
  currentProfile: string | null,
): "rows" | "locked" | null {
  if (profileRowsOffered(conversationId, device)) return "rows";
  return currentProfile && device?.claude_profiles?.can_launch ? "locked" : null;
}

/**
 * Only the session's runner (its author) may pick its provider profile: the
 * server refuses a co-owner's pick. A row with no author yet is a stub the
 * viewer is making; one with an author and no known viewer is not shown.
 */
export function viewerRunsSession(row: { user_id?: string | null } | undefined, viewerId: string | undefined): boolean {
  if (!row?.user_id) return true;
  return !!viewerId && row.user_id === viewerId;
}
