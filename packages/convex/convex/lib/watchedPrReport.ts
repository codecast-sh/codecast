// What a person's machine reports of a pull request it watches, and what the server makes of it.
//
// The machine sends what GitHub said, in GitHub's words: the pull request's fields, and the comments and reviews
// it found. It never says what may wake the session. The server does, with the rules a webhook goes through
// (lib/prWakeAuthor, lib/prWakeWords), and decides in the same mutation that stores what it saw, so two machines
// reporting one comment wake the session once. docs/architecture/pull-requests.md S7.

import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { watchedReadValidator } from "./watchedPrValidators";
import { checkLabel, foldShepherdState } from "@codecast/shared/contracts";
import { NOTE_BODY_MAX, REPORTS_PER_CALL, lookTimeOf } from "@codecast/shared/contracts/watchedPr";
import { closeOutShepherd, refreshConversationPrStatus, wakeShepherd } from "../prShepherd";
import { foldChecksState } from "./gitRefs";
import { mayWakeShepherd } from "./prWakeAuthor";
import { cardProblem, lookDue, withLook } from "./watchedMachines";
import { wakeForNoise } from "./prWakeWords";

type Watched = Doc<"watched_pull_requests">;
type Note = NonNullable<Watched["notes"]>[number];
type Read = Infer<typeof watchedReadValidator>;
export type WatchedReport = { id: Id<"watched_pull_requests">; read_ago_ms: number; read?: Read; notes?: Note[]; problem?: Watched["problem"] };
type Ctx = { db: any; scheduler?: any };

// Everything a machine sends is untrusted text: each field and each list has a size, kept here and not on the machine.
export const LIMITS = {
  /** Open pull requests one person may have watched. */
  perUser: 30,
  /** Read by one poll: more than may be turned on, since the undo of a killed session brings its rows back past the limit. */
  perPoll: 60,
  /** Reports in one call. */
  reports: REPORTS_PER_CALL,
  /** Notes in one report, and the notes a row keeps for its briefing. */
  notesPerReport: 100,
  notesKept: 40,
  /** Things already counted, remembered so a second look or machine is not a second wake. */
  seen: 300,
  checks: 40,
  /** GitHub accounts remembered as the person's own. */
  readers: 5,
  body: NOTE_BODY_MAX,
  text: 300,
  short: 100,
} as const;

const cut = (s: string | undefined, n: number) => (s === undefined ? undefined : s.slice(0, n));

export function clampRead(read: Read | undefined) {
  if (!read) return undefined;
  return {
    ...read,
    title: read.title.slice(0, LIMITS.text),
    head_ref: cut(read.head_ref, LIMITS.text),
    base_ref: cut(read.base_ref, LIMITS.text),
    head_sha: cut(read.head_sha, 64),
    mergeable_state: cut(read.mergeable_state, LIMITS.short),
    review_decision: cut(read.review_decision, LIMITS.short),
    author_login: read.author_login.slice(0, LIMITS.short),
    author_id: cut(read.author_id, 32),
    reader_login: cut(read.reader_login, LIMITS.short),
    reader_id: cut(read.reader_id, 32),
    checks: read.checks?.slice(0, LIMITS.checks).map((c) => ({ ...c, name: c.name.slice(0, LIMITS.text), url: cut(c.url, LIMITS.text), external_id: cut(c.external_id, LIMITS.short), suite_id: cut(c.suite_id, LIMITS.short), event: cut(c.event, LIMITS.short), app: cut(c.app, LIMITS.short), conclusion: cut(c.conclusion, LIMITS.short), status: c.status.slice(0, LIMITS.short) })),
  };
}

export const clampNote = (n: Note): Note => ({
  kind: n.kind,
  github_id: n.github_id,
  created_at: n.created_at,
  ...(n.edited_at != null ? { edited_at: n.edited_at } : {}),
  ...(n.author_login ? { author_login: n.author_login.slice(0, LIMITS.short) } : {}),
  ...(n.author_id ? { author_id: n.author_id.slice(0, 32) } : {}),
  ...(n.author_type ? { author_type: n.author_type.slice(0, 32) } : {}),
  ...(n.author_association ? { author_association: n.author_association.slice(0, 32) } : {}),
  body: n.body.slice(0, LIMITS.body),
  ...(n.html_url ? { html_url: n.html_url.slice(0, LIMITS.text) } : {}),
  ...(n.file_path ? { file_path: n.file_path.slice(0, LIMITS.text) } : {}),
  ...(n.line_number != null ? { line_number: n.line_number } : {}),
  ...(n.in_reply_to_id != null ? { in_reply_to_id: n.in_reply_to_id } : {}),
  ...(n.review_id != null ? { review_id: n.review_id } : {}),
  ...(n.review_state ? { review_state: n.review_state.slice(0, 32) } : {}),
});

/** A note's place in what was seen: its kind and id, and the time it last changed. A later edit is a new entry for the same thing. */
export const seenKey = (n: Pick<Note, "kind" | "github_id" | "created_at" | "edited_at">) => `${n.kind}:${n.github_id}@${n.edited_at ?? n.created_at}`;
const seenThing = (key: string) => key.slice(0, key.indexOf("@"));
const seenAt = (key: string) => Number(key.slice(key.indexOf("@") + 1));

/** The newest time anything on the row changed: what the machine pages back to. */
export const sinceOf = (row: Pick<Watched, "notes" | "created_at">): number =>
  (row.notes ?? []).reduce((at, n) => Math.max(at, n.edited_at ?? n.created_at), row.created_at);

/** The accounts the person's machines read with, this look's last. Two machines may be signed in to different ones, and each posts for the session. */
export function readersWith(known: Watched["readers"], login: string | undefined, id: string | undefined): NonNullable<Watched["readers"]> {
  const list = known ?? [];
  if (!login || list.some((r) => r.login === login && r.id === id)) return list;
  return [...list.filter((r) => (id ? r.id !== id : r.login !== login)), { login, ...(id ? { id } : {}) }].slice(-LIMITS.readers);
}

/** The scalar fields of a read, as a row holds them. */
export function rowFields(read: NonNullable<ReturnType<typeof clampRead>>, known?: Pick<Watched, "readers"> | null) {
  const { author_login, author_id, reader_login, reader_id, checks, mergeable, mergeable_state, ...rest } = read;
  // GitHub answers "unknown" for a while after every push to the base branch. That is no answer, so what it last said
  // stays (prShepherd.applyMergeState): written down, it would end a conflict and start it again, a wake each time.
  const merge = { ...(typeof mergeable === "boolean" ? { mergeable } : {}), ...(mergeable_state && mergeable_state !== "unknown" ? { mergeable_state } : {}) };
  const readers = readersWith(known?.readers, reader_login, reader_id);
  return { ...rest, ...merge, ...(readers.length ? { readers } : {}), author_github_username: author_login, ...(author_id ? { author_github_id: author_id } : {}), ...(checks ? { checks, checks_state: foldChecksState(checks as any) } : {}) };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The words a wake says for a thing someone wrote, as the webhook's own handlers would. */
async function wakeForNote(ctx: Ctx, row: Watched, n: Note, edited: boolean): Promise<void> {
  const author = { login: n.author_login, type: n.author_type, id: n.author_id };
  const who = n.author_login ?? "someone";
  const where = n.file_path ? `${n.file_path}${n.line_number ? `:${n.line_number}` : ""}` : "the pull request";
  if (n.kind === "review") {
    const state = n.review_state;
    if (state === "dismissed" || state === "pending") return;
    const words = state === "approved" ? "approved" : state === "changes_requested" ? "requested changes" : "commented";
    const worth = state === "changes_requested" || (n.body.trim() !== "");
    if (!edited && worth && (await mayWakeShepherd(ctx, row, author, n.author_association))) {
      return void (await wakeShepherd(ctx, row._id, state === "changes_requested" ? "changes_requested" : "review_submitted", `${who} ${words}`));
    }
    return await wakeForNoise(ctx, row, { author, association: n.author_association, detail: `${who} ${words}`, edited, approval: state === "approved" && !worth });
  }
  const detail = edited ? `${who} edited a comment` : n.kind === "line" ? `${who} on ${where}` : `${who} on the pull request`;
  if (!edited && n.body.trim() && (await mayWakeShepherd(ctx, row, author, n.author_association))) {
    return void (await wakeShepherd(ctx, row._id, n.kind === "line" ? "review_comment_created" : "issue_comment_created", detail));
  }
  await wakeForNoise(ctx, row, { author, association: n.author_association, detail, edited });
}

export type ReportResult = "applied" | "unchanged" | "stale" | "gone";

/**
 * Take one look in. The row is the owner's (the caller found it by user and id, so nothing here tells anyone that a
 * row they do not own exists), still shepherded, and the look is not older than the newest taken in.
 */
export async function applyReport(ctx: Ctx, row: Watched, report: WatchedReport, now: number, device = ""): Promise<ReportResult> {
  if (!row.shepherd_enabled || row.state !== "open") return "gone";
  // The time of the look is worked out here, on the server's clock, from how long ago the machine says it looked: a machine whose clock runs behind is not taken for an old one.
  const readAt = lookTimeOf(now, report.read_ago_ms);
  if (readAt < row.read_at) return "stale";

  // What each machine last saw, and what the card makes of them (lib/watchedMachines): nothing is written while neither moves.
  const mine = row.machines?.find((m) => m.device_id === device);
  const card = (machines: Watched["machines"]) => { const c = cardProblem(machines, now); return { problem: c.problem, problem_device: c.device_id, problem_at: c.at }; };

  if (report.problem) {
    const machines = withLook(row.machines, device, now, report.problem);
    const next = card(machines);
    // A problem is said again once every LOOK_REFRESH_MS, so the card can tell one that lasts from a machine that went off.
    const due = mine?.problem !== report.problem || lookDue(row.machines, device, now);
    if (!due && row.problem === next.problem && row.problem_device === next.problem_device) return "unchanged";
    await ctx.db.patch(row._id, { machines, ...next });
    if (row.shepherd_conversation_id) await refreshConversationPrStatus(ctx, row.shepherd_conversation_id);
    return "applied";
  }
  const read = clampRead(report.read);
  if (!read) return "unchanged";

  // What is new: a thing never counted, or one counted before whose time has moved (an edit).
  const seen = row.seen ?? [];
  const seenSet = new Set(seen);
  const things = new Set(seen.map(seenThing));
  // A look holds the newest hundred, so a thing older than all that was counted is one an earlier look left out (a
  // deleted comment makes room for it, or this look read fewer pages): it was there before, and only an edit is news.
  const oldest = seen.reduce((at, k) => Math.min(at, seenAt(k)), Infinity);
  const old = (at: number) => seen.length > 0 && at < oldest;
  const fresh: Array<{ note: Note; edited: boolean }> = [];
  for (const raw of (report.notes ?? []).slice(-LIMITS.notesPerReport)) {
    const note = clampNote(raw);
    const key = seenKey(note);
    if (seenSet.has(key) || old(seenAt(key))) continue;
    seenSet.add(key);
    fresh.push({ note, edited: things.has(seenThing(key)) || old(note.created_at) });
  }
  fresh.sort((a, b) => (a.note.edited_at ?? a.note.created_at) - (b.note.edited_at ?? b.note.created_at));

  const fields = rowFields(read, row);
  const checks = (fields.checks ?? row.checks ?? []) as NonNullable<Watched["checks"]>;
  const merged = { ...row, ...fields } as any;
  const shepherdState = foldShepherdState(merged);
  const patch: Record<string, unknown> = { ...fields, shepherd_state: shepherdState };
  if (shepherdState !== row.shepherd_state) patch.shepherd_state_at = now;
  if (fresh.length) {
    // An edited note takes its old copy's place without the listed stamp, so the briefing shows it again (lib/prOutstanding).
    const kept = (row.notes ?? []).filter((n) => !fresh.some((f) => noteThing(f.note) === noteThing(n)));
    patch.notes = [...kept, ...fresh.map((f) => f.note)].sort((a, b) => a.created_at - b.created_at).slice(-LIMITS.notesKept);
    patch.seen = [...seen.filter((k) => !fresh.some((f) => seenThing(k) === noteThing(f.note))), ...fresh.map((f) => seenKey(f.note))].slice(-LIMITS.seen);
  }
  const machines = withLook(row.machines, device, now);
  Object.assign(patch, card(machines));
  for (const key of Object.keys(patch)) if (sameJson(patch[key], (row as any)[key])) delete patch[key];
  // This machine's own look is written again when its last one is old, and at once when it had a problem or was not there.
  const machineDue = !!mine?.problem || lookDue(row.machines, device, now);
  if (machineDue) patch.machines = machines;

  const changed = Object.keys(patch).length > 0;
  if (!changed) return "unchanged";
  await ctx.db.patch(row._id, { ...patch, read_at: Math.max(readAt, row.read_at), looked_at: now });

  const updated = (await ctx.db.get(row._id)) as Watched;
  // The same moments a webhook wakes on, found by comparing with what was stored.
  for (const f of fresh) await wakeForNote(ctx, updated, f.note, f.edited);
  const failing = (list: typeof checks) => list.filter((c) => c.status === "completed" && c.conclusion && !["success", "neutral", "skipped", "cancelled"].includes(c.conclusion));
  // A check that fails again on a new commit is news: what failed before belongs to the old commit.
  const newCommit = !!updated.head_sha && updated.head_sha !== row.head_sha;
  const was = new Set(newCommit ? [] : failing(row.checks ?? []).map((c) => c.name));
  for (const c of failing(checks).filter((x) => !was.has(x.name))) await wakeShepherd(ctx, row._id, "check_failed", `${checkLabel(c)} ${c.conclusion}`);
  if (updated.checks_state === "success" && row.checks_state !== "success") await wakeShepherd(ctx, row._id, "checks_green");
  if (shepherdState === "conflicts" && row.shepherd_state !== "conflicts") await wakeShepherd(ctx, row._id, "conflict", read.base_ref ? `against ${read.base_ref}` : undefined);

  // The trigger behind it was cancelled, so the first wake took the row away (lib/prWakeBatch).
  if (!(await ctx.db.get(row._id))) return "gone";
  if (updated.state !== "open") await endWatch(ctx, updated, updated.state);
  else if (updated.shepherd_conversation_id) await refreshConversationPrStatus(ctx, updated.shepherd_conversation_id);
  return "applied";
}

const noteThing = (n: Pick<Note, "kind" | "github_id">) => `${n.kind}:${n.github_id}`;

/** The pull request is over: the shepherd stands down as for any pull request, and the person's row goes with it. */
export async function endWatch(ctx: Ctx, row: Watched, reason: "merged" | "closed"): Promise<void> {
  const conversation = row.shepherd_conversation_id;
  await closeOutShepherd(ctx, row, reason);
  await ctx.db.delete(row._id);
  if (conversation) await refreshConversationPrStatus(ctx, conversation);
}
