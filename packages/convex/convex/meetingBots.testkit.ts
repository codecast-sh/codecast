// Fixtures for the meeting bot tests (meetingBots.test.ts and its
// neighbours): a team of three, Recall's signed webhook posts, and rows in
// the states a test starts from. Two dots in the name keep the Convex
// bundler from deploying it.
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { recallSignature } from "./lib/recall";

const api = anyApi as any;
export const SECRET = "whsec_" + btoa("meeting-bots-test-key-0123456789");
export const BOT = "bot_abc";

export const MEET = "https://meet.google.com/abc-defg-hij";

const backends: any[] = [];

/** Cancels what a test left scheduled. A send's create runs on a timer, so on a
 *  busy machine it can start inside the next test and reach that test's fake Recall. */
export async function cancelLeftoverJobs() {
  for (const t of backends.splice(0)) {
    await t.run(async (ctx: any) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
    await t.finishInProgressScheduledFunctions();
  }
}

export async function seed() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x", features: { calls: true } } as any);
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "y", features: { calls: true } } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.test", active_team_id: team } as any);
    const ben = await ctx.db.insert("users", { name: "Ben", email: "ben@acme.test" } as any);
    const cat = await ctx.db.insert("users", { name: "Cat", email: "cat@other.test" } as any);
    for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
    await ctx.db.insert("team_memberships", { user_id: cat, team_id: other, role: "member", joined_at: now } as any);
    return { team, ana, ben, cat };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  return { t, ...ids, as };
}

let msg = 0;
export async function post(t: any, path: string, payload: unknown, opts: { sign?: boolean } = {}) {
  const body = JSON.stringify(payload);
  const id = `msg_${++msg}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.sign !== false) {
    headers["webhook-id"] = id;
    headers["webhook-timestamp"] = ts;
    headers["webhook-signature"] = `v1,${await recallSignature(SECRET, id, ts, body)}`;
  }
  return await t.fetch(path, { method: "POST", headers, body });
}

export const status = (meetId: string, event: string, sub_code: string | null = null) => ({
  event,
  data: { data: { code: event.slice(4), sub_code, updated_at: new Date().toISOString() }, bot: { id: BOT, metadata: { meet_id: meetId } } },
});

export const line = (meetId: string, who: { id: number; name: string; email?: string }, words: Array<[string, number]>) => ({
  event: "transcript.data",
  data: {
    data: {
      words: words.map(([text, at]) => ({ text, start_timestamp: { relative: at }, end_timestamp: { relative: at + 0.3 } })),
      participant: { id: who.id, name: who.name, is_host: false, platform: "desktop", extra_data: null, email: who.email ?? null },
    },
    bot: { id: BOT, metadata: { meet_id: meetId } },
  },
});

export async function sentBot(t: any, as: any, ana: string) {
  const row = await as(ana).mutation(api.meetingBots.send, { meeting_url: "https://meet.google.com/abc-defg-hij" });
  // Recall's create answered: the row knows its bot.
  await t.mutation((anyApi as any).meetingBots.recordCreate, { id: row._id, bot_id: BOT });
  return row;
}

export async function requestedRow(t: any, team: any, user: any, extra: Record<string, unknown> = {}) {
  return await t.run(async (ctx: any) => {
    const now = Date.now();
    return await ctx.db.insert("meeting_bots", {
      meet_id: "meet-1", user_id: user, team_id: team, meeting_url: MEET, platform: "google_meet",
      status: "requested", attempts: 0, created_at: now, updated_at: now, ...extra,
    });
  });
}
