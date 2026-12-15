import { DispatchNotWiredError } from "../store/mutativeMiddleware";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { withoutUndo } from "@platform/engine";

/** What a blank session is set to start under, as the picker names it. */
export type ClaudeProfilePick = { profile: string | null; model: string | null };

/**
 * The new-session picker's Claude provider profile choice. It paints the
 * session row at once; a session that exists on the server is then
 * reconfigured (the same relaunch a model pick uses) and a stub carries it into
 * its create (createSessionFromStub). `profile: null` is the default account.
 * A refusal puts back exactly what the row held before the pick, its catalog
 * model included: the optimistic write overwrites `model` on the server too
 * (the patch rides the generic conversations rail), so restoring only the
 * profile would leave "Default + Opus" with no model.
 */
export type ClaudeProfileBefore = ClaudeProfilePick & { rowModel: string | undefined };

/** What a row holds for its profile right now: the state to put back when a write that changes it is refused. */
export function snapshotClaudeProfile(conversationId: string, fallback: ClaudeProfilePick = { profile: null, model: null }): ClaudeProfileBefore {
  const store = useInboxStore.getState();
  const row: any = store.sessions[conversationId] ?? store.conversations[conversationId];
  return row
    ? { profile: (row.claude_profile ?? null) as string | null, model: (row.claude_profile_model ?? null) as string | null, rowModel: row.model as string | undefined }
    : { ...fallback, rowModel: undefined };
}

/** Put a snapshot back, as no undoable change. */
export function restoreClaudeProfile(conversationId: string, before: ClaudeProfileBefore): void {
  withoutUndo(() => useInboxStore.getState().setConversationClaudeProfile(conversationId, before.profile, before.model, { model: before.rowModel }));
}

export async function commitClaudeProfilePick(opts: {
  conversationId: string;
  prev: ClaudeProfilePick;
  next: ClaudeProfilePick;
  notify: (message: string) => void;
}): Promise<void> {
  const { conversationId, prev, next, notify } = opts;
  const store = useInboxStore.getState();
  const before = snapshotClaudeProfile(conversationId, prev);
  store.setConversationClaudeProfile(conversationId, next.profile, next.model);
  if (!isConvexId(conversationId)) return;
  try {
    await store.convCommand(conversationId, "reconfigureSession", {
      claude_profile: next.profile,
      model: next.profile ? next.model ?? "default" : "default",
    });
  } catch (err) {
    // A write parked for the outbox will apply on its own: keep the choice.
    if (err instanceof DispatchNotWiredError && err.parked) return;
    restoreClaudeProfile(conversationId, before);
    notify(err instanceof Error ? err.message : "Failed to switch profile");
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

/**
 * Whether the picker offers profile rows for a session on this machine. A new
 * session (a stub, not on the server yet) rides its create, which any daemon
 * that can launch a profile follows. A session already on the server is changed
 * by a relaunch, and only a daemon that reads the session's profile at every
 * launch (`live_profile`) follows that: an older one would ignore the pick, so
 * the rows are not shown. The server refuses the same change as a backstop.
 */
export function profileRowsOffered(
  conversationId: string,
  device: { claude_profiles?: { profiles: unknown[]; can_launch?: boolean; live_profile?: boolean } | null } | null | undefined,
): boolean {
  const report = device?.claude_profiles;
  if (!report?.can_launch || report.profiles.length === 0) return false;
  return !isConvexId(conversationId) || report.live_profile === true;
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
