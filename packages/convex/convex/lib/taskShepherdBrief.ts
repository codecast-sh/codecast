// What a task's shepherd is told: the comments since it was last told, who wrote each, and what else happened.
// Comments are read from the task, not copied into the shepherd row, so a chatty issue costs the row nothing and a
// comment is told once whichever way it reached the session (lib/taskShepherdWake). "Since" is the time a comment
// reached us (`_creationTime`), the same clock the waits and the watermark use: a tracker's own time says nothing about
// which side of a message a late webhook fell on.

import type { Doc } from "../_generated/dataModel";
import { MAX_BRIEF_COMMENTS, type BriefComment, type TaskBrief } from "./taskWakePrompt";
import { canAccessTask } from "./access";
import { isTeammate, keptLabel, ownerOf, trackerCommentVerdict, type TrackerWho } from "./taskWakeAuthor";

type Row = Doc<"task_shepherds">;
type Ctx = { db: any };
type Wait = NonNullable<Row["waits"]>[number];

/** Comments read from the newest back for one message. Past it the message says how many are not shown. */
export const READ_CAP = 300;

type Kept = NonNullable<Row["kept"]>[number];

/** What is kept, less the comments that were deleted since: a comment that is gone has nothing left to tell. */
export async function keptStanding(ctx: Ctx, kept: readonly Kept[] | undefined): Promise<Kept[]> {
  const out: Kept[] = [];
  for (const k of kept ?? []) if (!k.comment_id || (await ctx.db.get(k.comment_id))) out.push(k);
  return out;
}

const providerName = (p: string) => (p === "github" ? "GitHub" : p === "linear" ? "Linear" : p === "kaneo" ? "Kaneo" : p);

/** Are these the owner's or codecast's own words, or a session's, or already told to the session directly? */
export function isOwnWords(c: Doc<"task_comments">, row: Row, owner: Doc<"users"> | null): boolean {
  if (c.conversation_id || String(c.delivered_to_conversation_id ?? "") === String(row.conversation_id)) return true;
  if (c.author_user_id && String(c.author_user_id) === String(row.user_id)) return true;
  const ext = c.external;
  if (ext?.provider === "github" && ext.author && owner?.github_username && ext.author.toLowerCase() === owner.github_username.toLowerCase()) return true;
  // A system note (an unblocked notice, a status line) is nobody's comment.
  return !c.author_user_id && !ext;
}

/** May a comment's words go in a message nobody pressed? `own`: it is the owner's (nothing to say). `role`, `unnamed`: it may not wake the session. */
export type Judged = { go: true } | { go: false; why: "own" | "role" | "unnamed"; where: string; who?: string };

/**
 * The author rule, applied to a stored comment (GitHub's `author` is the account's login) when a message is built (or a closed task is reopened), so nothing that
 * was never judged goes out by default: a person who wrote in codecast, a bot as today, or what the tracker row says
 * wakes. A stored row has no email: a Linear or Kaneo person known only by email passes as a wait, and not here.
 */
export function commentJudge(ctx: Ctx, task: Doc<"tasks">, owner: Doc<"users"> | null): (c: Doc<"task_comments">) => Promise<Judged> {
  const info = ownerOf(owner);
  const byAuthor = new Map<string, Promise<Judged>>();
  const judge = async (c: Doc<"task_comments">): Promise<Judged> => {
    if (c.author_user_id) {
      // One writer is asked about once however many comments they wrote.
      const key = `user|${c.author_user_id}`;
      if (!byAuthor.has(key)) {
        byAuthor.set(key, (async (): Promise<Judged> => {
          const writer: Doc<"users"> | null = await ctx.db.get(c.author_user_id!);
          if (!writer) return { go: false, why: "unnamed", where: "codecast", who: c.author };
          return writer.is_bot || (await canAccessTask(ctx as any, writer._id, task)) ? { go: true } : { go: false, why: "role", where: "codecast", who: writer.name ?? c.author };
        })());
      }
      return await byAuthor.get(key)!;
    }
    const ext = c.external;
    if (!ext) return { go: false, why: "own", where: "codecast" };
    const who: TrackerWho = { provider: ext.provider, name: ext.author, id: ext.author_id, login: ext.provider === "github" ? ext.author : undefined, bot: ext.author_bot, role: ext.author_role };
    const says = async (): Promise<Judged> => {
      if (!info) return { go: false, why: "unnamed", where: ext.provider, who: ext.author };
      const verdict = trackerCommentVerdict(who, info, await isTeammate(ctx, task, who, info));
      return verdict.wake || verdict.why === "bot" ? { go: true } : { go: false, why: verdict.why, where: ext.provider, who: who.name ?? who.login };
    };
    // One author is asked about once however many comments they wrote.
    const key = [ext.provider, ext.author_id, ext.author, ext.author_bot, ext.author_role].join("|");
    if (!byAuthor.has(key)) byAuthor.set(key, says());
    return await byAuthor.get(key)!;
  };
  return judge;
}

async function labelOf(ctx: Ctx, c: Doc<"task_comments">): Promise<Pick<BriefComment, "where" | "author" | "standing">> {
  if (c.author_user_id) {
    const user = await ctx.db.get(c.author_user_id);
    return { where: "codecast", author: user?.name ?? c.author, standing: user?.is_bot ? "bot account" : "codecast teammate" };
  }
  const ext = c.external!;
  const name = providerName(ext.provider);
  const standing = ext.author_bot === true ? "bot or integration"
    : ext.author_role ? `${name} ${ext.author_role}`
    : ext.author_bot === false ? `a person of the ${name} workspace` : `${name} did not say who wrote it`;
  return { where: name, author: ext.author ?? "unknown", standing };
}

const KEPT_WHAT: Record<string, string> = { reopened: "reopened it", assigned: "assigned it", edited: "edited it", unblocked: "its blocker finished", comment: "commented" };

/**
 * The brief of one task, and what happened to its waits. `waits` are the ones this message carries: a comment wait whose
 * comment was told to the session directly, or is its own, has nothing left and is dropped, so the session hears each
 * comment once. `later` are waits for comments that reached us after `now`: they stay for the next message. `fresh` says
 * the message holds something that reached us after the last one went out.
 */
export async function gatherBrief(ctx: Ctx, row: Row, task: Doc<"tasks">, now: number): Promise<{ brief: TaskBrief; waits: Wait[]; later: Wait[]; fresh: boolean }> {
  const owner: Doc<"users"> | null = await ctx.db.get(row.user_id);
  const since = row.told_at ?? row.created_at;
  const ownWaits = row.waits ?? [];

  // The comments that wait are read by their ids, so a long thread cannot push them out of the read.
  const waited = new Map<string, Doc<"task_comments">>();
  const later: Wait[] = [];
  for (const w of ownWaits) {
    if (!w.comment_id || waited.has(String(w.comment_id))) continue;
    const c: Doc<"task_comments"> | null = await ctx.db.get(w.comment_id);
    // A comment the person pressed is told whichever side of the watermark it reached us on.
    if (!c || (!w.pressed && c._creationTime <= since)) continue;
    if (c._creationTime > now) { later.push(w); continue; }
    waited.set(String(c._id), c);
  }
  // The rest, from the newest back, within the read cap.
  const recent: Doc<"task_comments">[] = await ctx.db
    .query("task_comments")
    .withIndex("by_task_id", (q: any) => q.eq("task_id", task._id).gt("_creationTime", since).lte("_creationTime", now))
    .order("desc")
    .take(READ_CAP + 1);
  const capped = recent.length > READ_CAP;
  // A kept comment's words go only when the person sends it, whatever started this message. Of the rest, only what the
  // author rule lets go: anything else is counted in one line, without names or words.
  const standing = await keptStanding(ctx, row.kept);
  const held = new Set(standing.flatMap((k) => (k.comment_id ? [String(k.comment_id)] : [])));
  const judge = commentJudge(ctx, task, owner);
  const others: Doc<"task_comments">[] = [];
  let unsent = 0;
  for (const c of recent.slice(0, READ_CAP)) {
    if (waited.has(String(c._id)) || held.has(String(c._id)) || isOwnWords(c, row, owner)) continue;
    const judged = await judge(c);
    if (judged.go) others.push(c);
    else if (judged.why !== "own") unsent++;
  }
  const waitComments = [...waited.values()].filter((c) => !isOwnWords(c, row, owner)).sort((a, b) => a._creationTime - b._creationTime);

  // What the person pressed takes the room first, however old: past the cap the rest is not shown, but a press must be.
  const pressed = new Set(ownWaits.filter((w) => w.pressed && w.comment_id).map((w) => String(w.comment_id)));
  const byRoom = [...waitComments].sort((a, b) => Number(pressed.has(String(b._id))) - Number(pressed.has(String(a._id))) || b._creationTime - a._creationTime);
  const shownWaited = byRoom.slice(0, MAX_BRIEF_COMMENTS);
  const shownOthers = others.slice(0, Math.max(0, MAX_BRIEF_COMMENTS - shownWaited.length));
  const shown = [...shownWaited, ...shownOthers].sort((a, b) => a._creationTime - b._creationTime);
  const comments: BriefComment[] = [];
  for (const c of shown) comments.push({ ...(await labelOf(ctx, c)), at: c.created_at, text: c.text });

  const told = new Set(waitComments.map((c) => String(c._id)));
  const waits = ownWaits.filter((w) => (w.reason !== "comment" || (w.comment_id && told.has(String(w.comment_id)))) && !later.includes(w));
  // The description is printed only when nothing unconfirmed touched it: a kept edit of it is in the text as it stands now, and the message says only that it changed.
  const keptDescription = standing.some((k) => !k.comment_id && k.reason === "edited" && /description/.test(k.detail ?? ""));
  const edited = !keptDescription && waits.some((w) => w.reason === "edited" && /description/.test(w.detail ?? ""));
  const kept = standing.map((k) => ({ label: keptLabel(k), what: KEPT_WHAT[k.comment_id ? "comment" : k.reason ?? "edited"] ?? "did something" }));
  const sent = row.sent_at;
  const fresh = sent == null
    || waits.some((w) => w.at > sent)
    || [...waitComments, ...others].some((c) => c._creationTime > sent)
    || standing.some((k) => k.at > sent);
  return {
    waits,
    later,
    fresh,
    brief: {
      short_id: task.short_id ?? String(task._id),
      title: task.title ?? "",
      status: task.status,
      link: task.external?.url || undefined,
      waits: waits.map((w) => ({ reason: w.reason, at: w.at, detail: w.detail })),
      comments,
      older: waitComments.length - shownWaited.length + others.length - shownOthers.length,
      ...(capped ? { older_more: true } : {}),
      ...(unsent ? { unsent } : {}),
      ...(edited ? { description: task.description ?? "" } : {}),
      ...(kept.length ? { kept } : {}),
    },
  };
}
