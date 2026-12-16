// The Threads inbox's row types. One row per (viewer, thread) across every
// threaded system — chat threads, session comment threads, task comment
// streams — as threads.listMine returns them. The shape mirrors the server's
// ThreadInboxEntry (convex/threadsTypes.ts); keep the two in step.

export type ThreadKind = "chat" | "comment" | "task" | "page" | "code" | "decision";

/** The newest counted reply of a thread, for the collapsed card's preview. */
export type ThreadLastReply = {
  /** chat_messages | comments | task_comments id. */
  _id: string;
  user_id?: string;
  author_kind?: "user" | "agent";
  /** Resolved display name (task comments carry only a string author). */
  author_name?: string;
  /** An agent's reply names the session it came from, when the viewer may
   *  see it: the author string is the token owner's name, not the agent's. */
  session_title?: string;
  created_at: number;
  /** Plain text, at most 160 characters. */
  preview: string;
};

/** One row of threads.listMine. A derived snapshot (the raw thread_reads doc
 *  plus the server's unread numbers), synced as a delta overlay so a page of
 *  entries never prunes the rest, and patched optimistically on mark-read
 *  because its numbers reconcile by value. */
export type ThreadInboxRow = {
  /** `${kind}:${root_key}` — see threadRowId. */
  _id: string;
  kind: ThreadKind;
  /** chat: root chat_messages id. comment: `${conversation_id}:${anchorKey}`.
   *  task: task id. page: artifact id. code: `${repository}@${ref}#${anchorKey}`. */
  root_key: string;
  /** The entity's routing team; absent in the personal workspace. */
  team_id?: string;
  channel_id?: string;
  conversation_id?: string;
  task_id?: string;
  artifact_id?: string;
  message_id?: string;
  file_path?: string;
  line_number?: number;
  /** Code kind: the repository and ref the thread hangs on, and the pull
   *  request when the ref is one's head. */
  repository?: string;
  ref?: string;
  pull_request_id?: string;
  /** Decision kind: the session decision the thread hangs on, and its question. */
  decision_id?: string;
  title?: string;
  /** Decision kind: the decision still waits on an answer. */
  decision_open?: boolean;
  /** Decision kind: the thread holds a person's own words, not only pass
   *  and escalate records. */
  has_talk?: boolean;
  last_activity_at: number;
  last_read_at: number;
  updated_at: number;
  unread: number;
  unread_capped?: boolean;
  /** The unread part waits on the viewer: counted on the Threads badge.
   *  Other unread rows are activity, shown but never counted. */
  for_you?: boolean;
  last_reply?: ThreadLastReply | null;
  /** Page kind: the viewer's teams whose Threads view shows this personal
   *  page discussion (see threadRowInWorkspace). */
  page_teams?: string[];
};

/** One comment of a published page's discussion, as threads.listMine ships it
 *  (convex/threads.ts PageComment: the artifact_comments row minus the
 *  commenter's email). Optimistic stubs use a `pagecmtstub-` _id and carry a
 *  client_id the server row echoes, so the synced row supersedes the stub. */
export type PageCommentRow = {
  _id: string;
  artifact_id: string;
  author_name: string;
  author_user_id?: string;
  author_avatar?: string;
  parent_comment_id?: string;
  client_id?: string;
  text: string;
  anchor?: string;
  version: number;
  status: string; // "open" | "resolved"
  created_at: number;
};

/** The slice of a published page a Threads card needs, with its newest
 *  comments embedded (convex/threads.ts PageThreadEntity). Keyed by the
 *  artifact id — the page kind's root_key. */
export type PageThreadRow = {
  _id: string;
  slug: string;
  title: string;
  kind?: string;
  user_id: string;
  updated_at: number;
  comments: PageCommentRow[];
};

/** The store key of a thread row. */
export function threadRowId(kind: ThreadKind, rootKey: string): string {
  return `${kind}:${rootKey}`;
}

/** A row belongs to the workspace on screen. Absence normalized on both sides:
 *  a personal row has no team_id and the personal workspace has no team.
 *  PAGE rows are the exception: a published page is personal property with no
 *  routing team, so its discussion shows in the personal workspace and in each
 *  team whose people are in it (`page_teams`, the rule the server uses to
 *  carry them into team-scoped reads). Shared by the page, the badge and the
 *  mark-all sweep. */
export function threadRowInWorkspace(row: Pick<ThreadInboxRow, "team_id" | "kind" | "page_teams">, teamId: string | undefined): boolean {
  if (row.kind === "page" && teamId) return (row.page_teams ?? []).includes(String(teamId));
  return String(row.team_id ?? "") === String(teamId ?? "");
}

/** The Threads page's cursor (ephemeral UI in the store, so it survives
 *  leaving and re-entering the page): the thread the keyboard is on. Every
 *  thread renders open; the cursor only says where j/k, r and e act. */
export type ThreadsCursor = {
  id: string | null;
};
