import { isHostedAgentType } from "@codecast/shared/contracts";
import { isConvexId } from "./entityLinks";

/** A session not created on the server yet that has no folder to run in.
 *  ensureSessionCreated refuses to create one. Forks inherit the parent's
 *  folder, and the hosted assistant and a priority's orchestrator have none by design. */
export function stubNeedsFolder(id: string, row: { project_path?: string | null; git_root?: string | null; agent_type?: string | null; forked_from?: unknown; _start?: { orchestrator?: boolean } } | undefined): boolean {
  return !!row && !isConvexId(id) && !row.forked_from && !row.project_path && !row.git_root && !isHostedAgentType(row.agent_type ?? undefined) && !row._start?.orchestrator;
}

/** Where picking a folder is what unblocks a session, so the composer holds
 *  Send (hooks/useSendHold) and the pickers show: a folderless stub whose
 *  create was never issued. A create that was issued, as spawnSessionWithPrompt
 *  issues a pathless one on purpose, is in flight (pendingSessionCreates) or
 *  parked in the outbox behind its still-waiting first message; a stranded
 *  session's first message was marked failed instead. */
export function folderPickUnblocks(
  s: { sessions: Record<string, any>; conversations: Record<string, any>; pendingSessionCreates: Record<string, unknown>; pendingMessages: Record<string, Array<{ _isFailed?: boolean }> | undefined> },
  id: string,
): boolean {
  if (!stubNeedsFolder(id, s.sessions[id] ?? s.conversations[id]) || s.pendingSessionCreates[id]) return false;
  return (s.pendingMessages[id] ?? []).every((m) => m._isFailed);
}

const FOLDER_PICK_EVENT = "codecast-pick-folder";

/** Open the folder picker of the new session `id` (ProjectSwitcher listens):
 *  how the composer's held-send notice offers its fix in one press. */
export function requestFolderPick(id: string): void {
  window.dispatchEvent(new CustomEvent(FOLDER_PICK_EVENT, { detail: id }));
}

/** Calls `open` when a folder pick is requested for one of `ids`; returns the unsubscribe. */
export function onFolderPickRequest(ids: Array<string | undefined>, open: () => void): () => void {
  const listener = (e: Event) => { if (ids.includes((e as CustomEvent<string>).detail)) open(); };
  window.addEventListener(FOLDER_PICK_EVENT, listener);
  return () => window.removeEventListener(FOLDER_PICK_EVENT, listener);
}
