// What a story's own row says about writing it: whether it has settled, and whether its one commit's subject may stand as
// the headline. Apart from changesProse.ts, which reads the rest of a story only once these let it.
import { HEADLINE_MAX, cleanSubject, subjectKind, type ChangeCommit } from "@codecast/shared/changes";
import type { Doc } from "../_generated/dataModel";

/** A story is written once no commit has joined it for this long, or once its day has ended (spec 7.4). */
export const SETTLE_MS = 20 * 60_000;
/** A single fix or feature commit with a subject this long already reads as a headline (the skip path). */
export const SKIP_SUBJECT_CHARS = 60;

export type StoryStanding = Pick<Doc<"change_stories">, "_id" | "on_default_branch" | "last_at" | "commit_shas" | "conversation_ids">;

export const standingOf = ({ _id, on_default_branch, last_at, commit_shas, conversation_ids }: Doc<"change_stories">): StoryStanding =>
  ({ _id, on_default_branch, last_at, commit_shas, conversation_ids });

/**
 * The skip path (spec 7.4): a story of one whole fix or feature commit with no
 * session, whose subject is already a sentence, takes the subject as its
 * headline with no call. A slice of a batch commit never does: its subject
 * describes the whole batch. Neither does a subject that lists several changes
 * or would have to be clipped to fit.
 */
export function skipHeadline(story: Pick<Doc<"change_stories">, "commit_shas" | "conversation_ids" | "area_counts">, commits: readonly ChangeCommit[]): string | null {
  if (!maySkip(story)) return null;
  const c = commits.find((x) => x.sha === story.commit_shas[0]);
  if (!c || Object.keys(c.areas).some((a) => !(a in story.area_counts))) return null;
  const kind = subjectKind(c.subject);
  const cleaned = cleanSubject(c.subject);
  if (kind !== "fix" && kind !== "feature") return null;
  return cleaned.length >= SKIP_SUBJECT_CHARS && cleaned.length <= HEADLINE_MAX && namesOneChange(cleaned) ? cleaned : null;
}

/** Whether the row leaves the skip path open: one commit, no session. Its subject then decides. */
export const maySkip = (story: Pick<Doc<"change_stories">, "commit_shas" | "conversation_ids">): boolean =>
  story.commit_shas.length === 1 && !story.conversation_ids.length;

/** A subject that lists several changes ("a, b; c") is a batch summary, not a headline. */
function namesOneChange(subject: string): boolean {
  return !/[;,]\s/.test(subject);
}

/** When a story may be written: 20 minutes after its last commit, or when its day ends, whichever is first. */
export function settlesAt(story: Pick<Doc<"change_stories">, "last_at">, dayEnd: number): number {
  return Math.min(story.last_at + SETTLE_MS, dayEnd);
}
