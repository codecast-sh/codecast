// The changes that stay with a team when a session, or every session, leaves it (docs/architecture/changes.md CH14, rule
// 14): what each review that makes sessions private lists before the press. The phone's bundle reaches this file:
// relative imports, nothing DOM-only.
import { useMemo } from "react";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import type { StrictWorkspaceKey } from "../lib/workspaceScope";
import { useInboxStore } from "../store/inboxStore";
import { useCodeChanges, useSessionCodeChanges, useSyncCodeChanges } from "./useCodeChanges";
import { useStays } from "./useStays";

export type StayingChanges = {
  /** The changes left behind, as far as this window holds them. */
  stay: CodeChangeRow[];
  /** They were read. */
  read: boolean;
  /** Read, and there are none: nothing to ask about. */
  none: boolean;
  /** Not read within `readMs`, or refused: the review asks without them rather than keep the person waiting. */
  slow: boolean;
};

function useSettled(stay: CodeChangeRow[], ready: boolean, failed: boolean, readMs: number): StayingChanges {
  const read = ready && !failed;
  // The answer is in the store a moment after it is read: only one that stays empty has none.
  const none = useStays(read && !stay.length);
  const slow = useStays(!read, failed ? 0 : readMs);
  return { stay, read, none, slow };
}

/** A session's changes that some team keeps once the session is private, or in the workspace of `to`. */
export function useStayingChanges(conversationId: string, readMs: number, to: string | null = null): StayingChanges {
  const { changes, ready, failed } = useSessionCodeChanges(conversationId);
  const stay = useMemo(() => changes.filter((c) => c.workspace.startsWith("team:") && c.workspace !== `team:${to}`), [changes, to]);
  return useSettled(stay, ready, failed, readMs);
}

/** The viewer's own changes with a team, on one repository when it is named: what stays when all their sessions there leave it. */
export function useTeamStayingChanges(teamId: string, readMs: number, repository?: string | null): StayingChanges {
  const workspace = `team:${teamId}` as StrictWorkspaceKey;
  const { ready, error } = useSyncCodeChanges(workspace);
  const rows = useCodeChanges(workspace, repository);
  const me = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const stay = useMemo(() => rows.filter((c) => c.user_id === me), [rows, me]);
  return useSettled(stay, ready, !!error, readMs);
}
