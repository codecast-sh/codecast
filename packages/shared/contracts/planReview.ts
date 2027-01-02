// The rules of a plan review that the command and the server both hold (convex lib/planReview*.ts, cli planReviewCommand.ts).
// Pure: no I/O, so a test pins each refusal without a file system.

/** A round's text is stored in its own row beside the doc's copy; both must fit a Convex document (1 MiB). 200 000 bytes leaves room for the title, the hash and the doc's live state. */
export const PLAN_FILE_MAX_BYTES = 200_000;

const PATH_MAX_CHARS = 500;

/** Why a path the command sends cannot name a file inside the session's folder, or null. The command resolves links before it sends one; the server only holds the line that nothing leaves the folder. */
export function planPathRefusal(path: string): string | null {
  if (!path || path.length > PATH_MAX_CHARS || path.includes("\0")) return "The file path is empty or too long";
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path)) return "The file path must be relative to the session's folder";
  if (path.split(/[\\/]/).some((part) => part === ".." || part === "")) return "The file path must stay inside the session's folder";
  return null;
}

/** What the command knows of a file once it is open: where it resolves to, whether that is inside the folder, and what it is. */
export type PlanFileFacts = { relative: string; isFile: boolean; bytes: number; text?: string };

/** Why this file cannot go up for review, or null: the first rule it breaks, in the words the agent reads. */
export function planFileRefusal(path: string, facts: PlanFileFacts): string | null {
  const bad = planPathRefusal(facts.relative);
  if (bad) return `${path} is outside the session's folder (links are followed, and where they lead is judged): ${bad.toLowerCase()}`;
  if (!facts.isFile) return `${path} is not a regular file`;
  if (facts.bytes > PLAN_FILE_MAX_BYTES) return `${path} is ${facts.bytes} bytes; a plan to review is at most ${PLAN_FILE_MAX_BYTES} bytes`;
  if (facts.text !== undefined && facts.text.includes("\0")) return `${path} is not text`;
  if (facts.text !== undefined && !facts.text.trim()) return `${path} is empty`;
  return null;
}

/** A folder as two places on one machine name it: macOS holds /tmp, /var and /etc under /private, and a trailing slash is no difference. */
export function planPlaceKey(place: string): string {
  const bare = place.length > 1 ? place.replace(/\/+$/, "") : place;
  return bare.replace(/^\/private(?=\/(?:tmp|var|etc)(?:\/|$))/, "");
}

/** The folders a session recorded (its folder, its repository's root, its worktree), the only places a plan may be read from. */
export function planFolders(conv: { project_path?: string | null; git_root?: string | null; worktree_path?: string | null }): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [conv.git_root, conv.worktree_path, conv.project_path]) {
    if (typeof p !== "string" || !p.startsWith("/") || p === "/" || seen.has(planPlaceKey(p))) continue;
    seen.add(planPlaceKey(p));
    out.push(p.length > 1 ? p.replace(/\/+$/, "") : p);
  }
  return out;
}

/** Why the folder the command read the file from is not this session's, or null. `folders` is what the session's row recorded. */
export function planRootRefusal(folders: string[], root: string): string | null {
  if (folders.length === 0) return "This session has no folder on record, so there is no folder to read a plan from. Start the session in the repository that holds the plan";
  if (!root.startsWith("/") || root.includes("\0")) return "The folder the plan was read from is not an absolute path";
  return folders.some((f) => planPlaceKey(f) === planPlaceKey(root)) ? null : `${root} is not this session's folder (${folders.join(", ")})`;
}

/** A plan's overview comment is a note with no quote at this block index. One per person and round: its client id is fixed by the plan and the round. */
export const PLAN_OVERVIEW_BLOCK = -1;
export const overviewNoteId = (planId: string, round: number): string => `overview:${planId}:${round}`;

/** The notes one save carries, whoever sends it: more are sent in several saves. */
export const PLAN_NOTES_PER_SAVE = 100;
/** The notes of one person on one plan that are not sent yet: the most the server keeps for them. Notes already sent, and other people's, take none of this room, and a press that sends the notes gives it back. */
export const PLAN_UNSENT_NOTES_MAX = 500;
/** The sent notes the plan's page reads: the newest ones. A plan after many rounds holds more, and the page asks for no more than it draws. */
export const PLAN_SENT_NOTES_READ = 200;

/** What a person is told when notes were not saved for want of room (on a note's save and on a press): what to do, in words. */
export const planNotesFullWords = (over: number): string =>
  `${over === 1 ? "1 note was" : `${over} notes were`} not saved: a plan keeps at most ${PLAN_UNSENT_NOTES_MAX} unsent notes of one person. Delete ${over === 1 ? "a note" : `${over} notes`}, then try again`;

/** What one note holds: its words, its quoted passage (a whole block, a long table or listing among them, which a person cannot shorten) and its id. A note past any of them is refused (`not_taken`), never cut: a cut note would reach the agent short, with nobody told. */
export const PLAN_NOTE_MAX_CHARS = 20_000;
export const PLAN_NOTE_QUOTE_MAX_CHARS = PLAN_NOTE_MAX_CHARS;
export const PLAN_NOTE_ID_MAX_CHARS = 100;

/** Whether a note is past what the server holds. The page counts the same notes by this before a press, and the server refuses by it. */
export const planNoteTooLong = (n: { client_id?: string; quote?: string; body?: string }): boolean =>
  (n.body?.length ?? 0) > PLAN_NOTE_MAX_CHARS || (n.quote?.length ?? 0) > PLAN_NOTE_QUOTE_MAX_CHARS || (n.client_id?.length ?? 0) > PLAN_NOTE_ID_MAX_CHARS;

/** What a person is told when notes are past their limits (on a save and on a press): what to do, in words. */
export const planNotesTooLongWords = (count: number): string =>
  `${count === 1 ? "1 note is" : `${count} notes are`} too long: a note and its quote hold at most ${PLAN_NOTE_MAX_CHARS.toLocaleString("en-US")} characters each. Shorten or delete ${count === 1 ? "it" : "them"}, then try again`;

/** What the server takes of a note and sends: a note with a quote or words. A blank one is dropped, a picture is never a plan note. */
export const planNoteTaken = (n: { quote: string; body: string }): boolean => !!(n.body.trim() || n.quote.trim());

/** How a plan review card reads, from its row: waiting for the person, changes sent (the agent edits), approved, dismissed by the person (the agent still waits), taken back by the agent, or its session ended. */
export type PlanLook = "waiting" | "changes" | "approved" | "dismissed" | "withdrawn" | "ended";

export function planLookOf(card: { status: string; answer_index?: number; asker_ended?: boolean }): PlanLook {
  if (card.status === "pending" || card.status === "checking") return card.asker_ended ? "ended" : "waiting";
  if (card.status === "answered") return card.answer_index === 0 ? "approved" : "changes";
  return card.status === "dismissed" ? "dismissed" : "withdrawn";
}

/**
 * Whether the session a plan's card asks in can no longer take the answer: it ended, was killed from the inbox, or is gone.
 * The one rule the server answers by (convex answerPlanReview) and the bar reads (`asker_gone` on the card's row). A session a
 * person only closed (isClosedSession) is alive and takes the answer, which wakes it, so it is not gone.
 */
export const planSessionGone = (conversation: { ended_at?: number | null; inbox_killed_at?: number | null } | null | undefined): boolean =>
  !conversation || !!conversation.ended_at || !!conversation.inbox_killed_at;

/** The one rule for a plan's page, its document's page and the phone: while an agent waits on the plan or is revising it, the page is read only and draws the round's own text, so what was read is what is approved. When nobody revises it (approved, taken back, ended) it is an ordinary plan again, edits show, and its document is what the page draws. */
export const planUnderRevision = (look: PlanLook | null | undefined): boolean => look === "waiting" || look === "changes" || look === "dismissed";

/** What a refused answer to a plan's card says: the card is answered from the plan's page only (convex answerPlanReview). */
export const PLAN_ANSWER_ONLY_FROM_PLAN = "A plan review is answered from the plan's page: Approve, or Request changes with your notes";
/** What editing a plan's card says: the text under review is the plan file, and asking again is the next round. */
export const PLAN_CARD_NOT_EDITED = "A plan review card cannot be edited: edit the plan file, then run cast plan review <file> again for the next round";
