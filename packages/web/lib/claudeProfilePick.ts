import { claudeProfileRowsOffered } from "@codecast/shared/contracts/claudeProfileLook";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { DispatchNotWiredError, isRefusedDispatchError } from "../store/mutativeMiddleware";
import { wasDispatchFailureReported } from "./dispatchBinding";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { withoutUndo } from "@platform/engine";

/** What a blank session is set to start under, as the picker names it. */
export type ClaudeProfilePick = { profile: string | null; model: string | null };

export type ClaudeProfileBefore = ClaudeProfilePick & { rowModel: string | undefined };

/** What a row holds for its profile right now: the state to put back when a write that changes it is refused. */
export function snapshotClaudeProfile(conversationId: string, fallback: ClaudeProfilePick = { profile: null, model: null }): ClaudeProfileBefore {
  const store = useInboxStore.getState();
  const row: any = store.sessions[conversationId] ?? store.conversations[conversationId];
  return row
    ? { profile: (row.claude_profile ?? null) as string | null, model: (row.claude_profile_model ?? null) as string | null, rowModel: row.model as string | undefined }
    : { ...fallback, rowModel: undefined };
}

/**
 * Put a snapshot back, as no undoable change, when the row still shows what the
 * refused write painted (`shown`). A later pick that has painted since is what
 * the server holds, and rolling back over it would leave the row saying
 * otherwise.
 */
export function restoreClaudeProfile(conversationId: string, before: ClaudeProfileBefore, shown: ClaudeProfilePick): void {
  const now = snapshotClaudeProfile(conversationId, shown);
  if (now.profile !== shown.profile || now.model !== shown.model) return;
  withoutUndo(() => useInboxStore.getState().setConversationClaudeProfile(conversationId, before.profile, before.model, { model: before.rowModel }));
}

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
export async function commitClaudeProfilePick(opts: {
  conversationId: string;
  prev: ClaudeProfilePick;
  next: ClaudeProfilePick;
  notify: (message: string) => void;
}): Promise<void> {
  const { conversationId, prev, next, notify } = opts;
  const store = useInboxStore.getState();
  // Overlapping picks share one baseline, the last state the server accepted: a refused pick goes back to it,
  // not to the paint of a pick that was itself refused (or is still in flight).
  const flight = inflight.get(conversationId) ?? { baseline: snapshotClaudeProfile(conversationId, prev), count: 0, latest: 0 };
  inflight.set(conversationId, flight);
  flight.count++;
  const mine = ++flight.latest; // by order, not by value: the same pick twice is two picks
  store.setConversationClaudeProfile(conversationId, next.profile, next.model);
  const painted = snapshotClaudeProfile(conversationId, next);
  try {
    if (!isConvexId(conversationId)) return;
    await store.convCommand(conversationId, "reconfigureSession", {
      claude_profile: next.profile,
      model: next.profile ? next.model ?? "default" : "default",
    });
    flight.baseline = painted;
  } catch (err) {
    // A write parked or still being retried will apply on its own: keep the choice.
    if (!isRefusedDispatchError(err)) return;
    // Only the newest pick puts the row back: an older refusal is already painted over by a pick the server holds or is still weighing.
    if (flight.latest === mine) restoreClaudeProfile(conversationId, flight.baseline, next);
    // The failure toast says it once, in plain words, when the dispatch bridge has already; the engine's own text never reaches a person.
    if (!wasDispatchFailureReported(err)) notify(err instanceof DispatchNotWiredError ? "Failed to switch profile" : humanizeConvexError(err, "Failed to switch profile"));
  } finally {
    if (--flight.count === 0) inflight.delete(conversationId);
  }
}

const inflight = new Map<string, { baseline: ClaudeProfileBefore; count: number; latest: number }>();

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
