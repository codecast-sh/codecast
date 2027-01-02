// What a person's machine asks of the server about the pull requests it watches: turn one on or off, read where it
// stands, and the once-a-minute exchange (what to look at, and what was seen). Every row is found by its owner: a
// lookup by repository and number carries the caller, and an id that is not theirs answers exactly as one that does
// not exist, so nobody can learn that another person watches a pull request. docs/architecture/pull-requests.md S7.

import type { Infer } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { watchedReadValidator } from "./watchedPrValidators";
import { foldShepherdState, normalizeRepository } from "@codecast/shared/contracts";
import { verifyApiToken } from "../apiTokens";
import { findConversationByAnyRef } from "../conversationSessionLookup";
import { bindShepherd, refreshConversationPrStatus } from "../prShepherd";
import { ownDevice } from "./ownDevice";
import { sessionLeftOut } from "./sessionStarts";
import { lookTimeOf } from "@codecast/shared/contracts/watchedPr";
import { ghAfter, type GhLook } from "./watchedMachines";
import { LIMITS, applyReport, clampNote, clampRead, rowFields, seenKey, sinceOf, type WatchedReport } from "./watchedPrReport";

type Watched = Doc<"watched_pull_requests">;
type Ctx = { db: any; scheduler?: any };
type Note = NonNullable<Watched["notes"]>[number];
type Read = Infer<typeof watchedReadValidator>;

async function requireOwner(ctx: Ctx, apiToken: string): Promise<Id<"users">> {
  const auth = await verifyApiToken(ctx, apiToken);
  if (!auth) throw new Error("Unauthorized");
  return auth.userId;
}

/** The person's own row for a pull request: by owner first, always. */
export const mineByNumber = (ctx: Ctx, userId: Id<"users">, repository: string, number: number): Promise<Watched | null> =>
  ctx.db.query("watched_pull_requests").withIndex("by_user_repository_number", (q: any) => q.eq("user_id", userId).eq("repository", normalizeRepository(repository)).eq("number", number)).first();

const mineById = async (ctx: Ctx, userId: Id<"users">, id: Id<"watched_pull_requests">): Promise<Watched | null> => {
  const row = (await ctx.db.get(id)) as Watched | null;
  return row && String(row.user_id) === String(userId) ? row : null;
};

/** What the CLI prints of a row: nothing the person does not already know of their own pull request. */
export const summary = (row: Watched, session?: Doc<"conversations"> | null) => ({
  repository: row.repository, number: row.number, title: row.title, state: row.state,
  shepherd_state: row.shepherd_state ?? foldShepherdState(row as any),
  enabled: !!row.shepherd_enabled, wakes: row.shepherd_wakes ?? "work",
  session_short_id: session?.short_id ?? null, looked_at: row.looked_at, problem: row.problem ?? null,
});

export type WatchCommand = {
  api_token: string;
  action: "on" | "off" | "status";
  repository: string;
  number: number;
  session?: string;
  wakes?: "work" | "everything";
  /** What the machine's gh read of the pull request when it was turned on, comments and reviews included. */
  read?: Read;
  notes?: Note[];
  read_ago_ms?: number;
  /** The gate's (lib/noMemory.ts `hides`): the answer names no session the caller may not know of. */
  agent_read?: boolean;
  no_memory?: boolean;
};

export async function watchCommand(ctx: Ctx, args: WatchCommand) {
  const userId = await requireOwner(ctx, args.api_token);
  const repository = normalizeRepository(args.repository);
  const row = await mineByNumber(ctx, userId, repository, args.number);
  // The session behind a row is named only to a caller who may know of it (a session without memory is named to no other, and names none).
  const leftOut = sessionLeftOut(args);
  const shown = (session: Doc<"conversations"> | null | undefined) => (session && leftOut?.(session) ? null : session);
  if (args.action === "status") return { pull_request: row ? summary(row, shown(row.shepherd_conversation_id ? await ctx.db.get(row.shepherd_conversation_id) : null)) : null };
  if (args.action === "off") {
    if (!row) return { pull_request: null };
    const conversation = row.shepherd_conversation_id;
    await bindShepherd(ctx as any, row, undefined, false);
    await ctx.db.delete(row._id);
    if (conversation) await refreshConversationPrStatus(ctx, conversation);
    return { pull_request: summary({ ...row, shepherd_enabled: false }) };
  }

  // On: the session must be the person's own, and what their machine read is what counts as already seen.
  if (!args.session) throw new Error("Naming a session is required to start shepherding");
  const conversation = await findConversationByAnyRef(ctx as any, args.session, userId);
  if (!conversation) throw new Error(`No session of yours matches "${args.session}"`);
  const read = clampRead(args.read);
  if (!read) throw new Error("The pull request was not read");
  if (read.state !== "open") throw new Error(`${repository}#${args.number} is already ${read.state}, so there is nothing to shepherd`);
  if (!row) {
    // Only the rows that are shepherded count: a killed session's row, kept for the undo, is not one of the thirty.
    const open = await ctx.db.query("watched_pull_requests").withIndex("by_user_repository_number", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("shepherd_enabled"), true)).take(LIMITS.perUser);
    if (open.length >= LIMITS.perUser) throw new Error(`At most ${LIMITS.perUser} pull requests can be watched from your machine at once`);
  }
  const now = Date.now();
  const notes = (args.notes ?? []).slice(-LIMITS.notesPerReport).map(clampNote).sort((a, b) => a.created_at - b.created_at);
  const fields = rowFields(read, row);
  const base = {
    ...fields,
    shepherd_state: foldShepherdState({ ...(row ?? {}), ...fields } as any),
    notes: notes.slice(-LIMITS.notesKept),
    seen: notes.map(seenKey).slice(-LIMITS.seen),
    read_at: lookTimeOf(now, args.read_ago_ms),
    looked_at: now,
    problem: undefined,
  };
  let id = row?._id as Id<"watched_pull_requests"> | undefined;
  // Turned on again for the session it already has (a skill does that again and again): what waits stays, and what
  // arrived since the last look is still to be heard, so nothing it saw is made "already seen".
  const again = !!row?.shepherd_enabled && String(row.shepherd_conversation_id) === String(conversation._id);
  if (id && again) await ctx.db.patch(id, { title: base.title });
  else if (id) await ctx.db.patch(id, base);
  else id = await ctx.db.insert("watched_pull_requests", { user_id: userId, workspace: `user:${userId}`, repository, number: args.number, ...base, shepherd_state_at: now } as any);
  await bindShepherd(ctx as any, (await ctx.db.get(id)) as any, conversation._id as Id<"conversations">, true, args.wakes);
  const after = (await ctx.db.get(id)) as Watched;
  return { pull_request: summary(after, shown(conversation as any)) };
}

/**
 * The exchange once a minute. Reports go first (several looks, each answered on its own), then the answer lists what
 * this person's machine should look at: open, shepherded, and how far back to read (`since`).
 */
export async function watchPoll(ctx: Ctx, args: { api_token: string; device_id?: string; reports?: WatchedReport[] }) {
  const userId = await requireOwner(ctx, args.api_token);
  const now = Date.now();
  // The machine's own id counts only when it is one of this person's: anything else is an older cli's report, from no machine.
  const reports = (args.reports ?? []).slice(0, LIMITS.reports);
  const device = args.device_id && args.device_id.length <= 128 ? await ownDevice(ctx, userId, args.device_id) : null;
  const results: Array<{ id: Id<"watched_pull_requests">; result: string }> = [];
  const looks: GhLook[] = [];
  let told = false;
  for (const report of reports) {
    const row = await mineById(ctx, userId, report.id);
    const result = row ? await applyReport(ctx, row, report, now, device?.device_id ?? "") : "gone";
    results.push({ id: report.id, result });
    if (report.problem && result === "applied") told = true;
    if (row && result !== "gone" && result !== "stale") looks.push({ repository: row.repository, ...(report.problem ? { problem: report.problem } : {}) });
  }
  // Disabled rows are left out of the read, so none pushes a live one off the list.
  const rows: Watched[] = await ctx.db.query("watched_pull_requests").withIndex("by_user_repository_number", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("shepherd_enabled"), true)).take(LIMITS.perPoll);
  const open = rows.filter((r) => r.state === "open");
  // What the machine's gh comes to: written when it changes, and while a problem lasts once in a while. With nothing left to watch there is nothing to mend.
  if (device && !open.length && device.gh_watch) await ctx.db.patch(device._id, { gh_watch: undefined });
  else if (device && (looks.length || device.gh_watch)) {
    // Only repositories still watched are kept, so turning one off lifts its "no access" even when nothing else looked.
    const { next, write } = ghAfter(device.gh_watch, looks, now, new Set(open.map((r) => r.repository)), told);
    if (write) await ctx.db.patch(device._id, { gh_watch: next });
  }
  return {
    results,
    watch: open.map((r) => ({ id: r._id, repository: r.repository, number: r.number, since: sinceOf(r), looked_at: r.looked_at })),
  };
}
