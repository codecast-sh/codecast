import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { useInboxStore } from "../store/inboxStore";
import { withoutUndo } from "../store/undoStack";
import { restoreClaudeProfile, type ClaudeProfileBefore } from "./claudeProfilePick";

/**
 * A project switch whose write failed: put back what it painted, the old path
 * and the Claude provider profile it dropped, but only when the server refused
 * it for good (isRefusedDispatchError). A transient failure leaves the switch
 * queued in the outbox, and the profile write is a queued dispatch too, so
 * putting either back would land on the server after the switch replays: the
 * session would sit on a machine without its profile and its next relaunch
 * would be refused. A parked write is on its way as well. Returns whether it
 * rolled back, and a caller says the switch failed only then. Each part goes
 * back only while the row still shows what the switch painted: a path or
 * profile pick made during the switch is newer than the refusal.
 */
export function rollBackRefusedProjectSwitch(
  err: unknown,
  /** The caller's id, which the switch painted the row under: the path and the profile go back under it. The server's id only finds the row once the stub is gone. */
  ids: { convexId: string; id: string },
  prior: {
    /** The path the switch replaced (`prev`) and the one it painted (`shown`). */
    path?: { prev: string; shown: string };
    claudeProfile?: ClaudeProfileBefore;
  },
): boolean {
  if (!isRefusedDispatchError(err)) return false;
  // Only while the row still shows the path this switch painted: a later pick is newer than the refusal.
  if (prior.path && shownPathOf(ids) === prior.path.shown) withoutUndo(() => useInboxStore.getState().updateSessionProject(ids.id, prior.path!.prev));
  if (prior.claudeProfile) restoreClaudeProfile(ids.id, prior.claudeProfile, { profile: null, model: null });
  return true;
}

function shownPathOf(ids: { convexId: string; id: string }): string | undefined {
  const store = useInboxStore.getState();
  const row: any = store.sessions[ids.id] ?? store.conversations[ids.id] ?? store.sessions[ids.convexId] ?? store.conversations[ids.convexId];
  return row?.project_path;
}
