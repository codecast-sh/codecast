// "You stopped here": where the caller last stopped reading a session, on any
// of their devices (sessionViews.previousVisitOf). Views are written through
// the real report paths, so the read is checked against what the log holds.
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { VIEW_COUNTS_AFTER_MS, previousVisit } from "./lib/sessionViews";

const T0 = 1_800_000_000_000;
const MIN = 60_000;

afterEach(() => setSystemTime());
const at = (ms: number) => setSystemTime(new Date(ms));

async function seed() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const me = await ctx.db.insert("users", { name: "Me" } as any);
    const mate = await ctx.db.insert("users", { name: "Mate" } as any);
    const team = await ctx.db.insert("teams", { name: "Team" } as any);
    for (const user of [me, mate]) await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: me, short_id: "jx7team", project_path: "/src/app", agent_type: "claude_code", is_private: false,
      team_id: team, team_visibility: "full", session_id: "s1", started_at: 1, updated_at: 1, message_count: 0, status: "active",
    } as any);
    const solo = await ctx.db.insert("conversations", {
      user_id: me, short_id: "jx7solo", project_path: "/src/app", agent_type: "claude_code", is_private: true,
      session_id: "s2", started_at: 1, updated_at: 1, message_count: 0, status: "active",
    } as any);
    return { me, mate, team, conv, solo };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  return { t, ...ids, asMe: as(ids.me), asMate: as(ids.mate) };
}
type Seed = Awaited<ReturnType<typeof seed>>;

/** A person's client shows a session from `from` to `to` (its heartbeat every
 *  30s keeps the row alive), then leaves it. */
async function view(who: Seed["asMe"], conv: Id<"conversations">, from: number, to: number, client = "win-1", surface = "desktop") {
  for (let t = from; t < to; t += 30_000) {
    at(t);
    await who.mutation(api.pushRouter.reportPresence, { focused: true, idle_ms: 0, viewing_conversation_id: conv, client_id: client, surface });
  }
  at(to);
  await who.mutation(api.pushRouter.reportPresence, { focused: true, idle_ms: 0, client_id: client, surface });
}
async function open(who: Seed["asMe"], conv: Id<"conversations">, from: number, client = "win-1", surface = "desktop") {
  at(from);
  await who.mutation(api.pushRouter.reportPresence, { focused: true, idle_ms: 0, viewing_conversation_id: conv, client_id: client, surface });
}
const say = (s: Seed, conv: Id<"conversations">, timestamp: number, over: Record<string, unknown> = {}) =>
  s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "done", timestamp, ...over } as any));
/** A prompt in the transcript; `by` is who sent it through codecast (a prompt typed in a terminal has no author). */
const prompt = (s: Seed, conv: Id<"conversations">, timestamp: number, by?: Id<"users">, content = "next?") =>
  s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: conv, role: "user", content, nav_prompt: true, timestamp, ...(by ? { from_user_id: by } : {}) } as any));
/** A background task, monitor or subagent finishing: a user row that is not a prompt and holds no tool results. */
const notify = (s: Seed, conv: Id<"conversations">, timestamp: number, id = "t1") =>
  s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: conv, role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`, timestamp } as any));
const read = (who: Seed["asMe"], conv: Id<"conversations">, now: number, client_id?: string) => {
  at(now);
  return who.query(api.sessionViews.previousVisitOf, { conversation_id: conv, ...(client_id ? { client_id } : {}) });
};

describe("previousVisitOf", () => {
  test("the divider sits at the end of the last view, with the messages after it counted", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 5 * MIN); // read during the view
    await say(s, s.conv, T0 + 20 * MIN);
    await notify(s, s.conv, T0 + 25 * MIN); // a task finished: the reply after it is a turn of its own
    await say(s, s.conv, T0 + 30 * MIN);
    await prompt(s, s.conv, T0 + 40 * MIN, s.mate); // a teammate's prompt is news
    await say(s, s.conv, T0 + 50 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 2 * 60 * MIN)).toEqual({ until: T0 + 10 * MIN, surface: "desktop", new_count: 4, more: false });
  });

  test("a prompt the caller wrote after the view moves the point up to it: the terminal is invisible to the view log", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 20 * MIN);
    await prompt(s, s.conv, T0 + 30 * MIN); // typed in a terminal: no author, the session is theirs
    await say(s, s.conv, T0 + 31 * MIN);
    await prompt(s, s.conv, T0 + 40 * MIN, s.me); // sent through codecast
    await prompt(s, s.conv, T0 + 45 * MIN, s.mate);
    await say(s, s.conv, T0 + 50 * MIN);
    // Everything before their own latest prompt is read; the teammate's prompt and the reply after it are news.
    // The point is a prompt, not a view: it names no device.
    expect(await read(s.asMe, s.conv, T0 + 2 * 60 * MIN)).toEqual({ until: T0 + 40 * MIN, surface: "prompt", new_count: 2, more: false });
    // Nothing but their own prompts after the view: no divider.
    const quiet = await seed();
    await view(quiet.asMe, quiet.conv, T0, T0 + 10 * MIN);
    for (let n = 1; n <= 20; n++) await prompt(quiet, quiet.conv, T0 + (10 + n) * MIN);
    expect(await read(quiet.asMe, quiet.conv, T0 + 2 * 60 * MIN)).toBeNull();
  });

  test("a notice delivered under the caller's id is news, not a prompt they wrote", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    for (let n = 1; n <= 30; n++) await say(s, s.conv, T0 + (10 + n) * MIN); // one turn
    await prompt(s, s.conv, T0 + 45 * MIN, s.me, formatSessionMessage("codecast", "the message was not delivered"));
    await prompt(s, s.conv, T0 + 46 * MIN, s.me, formatSessionMessage("jx7other", "done with the review"));
    await say(s, s.conv, T0 + 50 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 2 * 60 * MIN)).toEqual({ until: T0 + 10 * MIN, surface: "desktop", new_count: 4, more: false });
  });

  test("a prompt with no author belongs to the session's owner, not to a teammate reading it", async () => {
    const s = await seed();
    await view(s.asMate, s.conv, T0, T0 + 10 * MIN, "mate-1", "web");
    await prompt(s, s.conv, T0 + 20 * MIN); // the owner in a terminal
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toEqual({ until: T0 + 10 * MIN, surface: "web", new_count: 1, more: false });
    await prompt(s, s.conv, T0 + 30 * MIN, s.mate); // the teammate's own, sent through codecast
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toBeNull();
  });

  test("tool-only turns and tool results are not counted as new messages", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 20 * MIN, { content: undefined, tool_calls: [{ id: "t1", name: "Read", input: "{}" }] });
    await s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: s.conv, role: "user", tool_results: [{ tool_use_id: "t1", content: "ok" }], timestamp: T0 + 21 * MIN } as any));
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toBeNull();
    await say(s, s.conv, T0 + 22 * MIN);
    expect((await read(s.asMe, s.conv, T0 + 60 * MIN))?.new_count).toBe(1);
  });

  test("a reply split into several text rows is one turn; a prompt between starts the next", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 20 * MIN);
    await say(s, s.conv, T0 + 21 * MIN, { content: undefined, tool_calls: [{ id: "t1", name: "Read", input: "{}" }] });
    await s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: s.conv, role: "user", tool_results: [{ tool_use_id: "t1", content: "ok" }], timestamp: T0 + 22 * MIN } as any));
    await say(s, s.conv, T0 + 23 * MIN); // tool calls and their results do not end a turn
    expect((await read(s.asMe, s.conv, T0 + 60 * MIN))?.new_count).toBe(1);
    await prompt(s, s.conv, T0 + 30 * MIN, s.mate);
    await say(s, s.conv, T0 + 31 * MIN);
    await say(s, s.conv, T0 + 32 * MIN);
    expect((await read(s.asMe, s.conv, T0 + 60 * MIN))?.new_count).toBe(3);
  });

  test("an agent reporting after each background task it started: every report is a turn of its own", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 11 * MIN, { content: "started 3 workers" });
    for (let i = 0; i < 3; i++) {
      const t = T0 + 30 * MIN + i * 25 * MIN;
      await notify(s, s.conv, t, `w${i}`);
      await say(s, s.conv, t + MIN, { content: undefined, tool_calls: [{ id: `r${i}`, name: "Read", input: "{}" }] });
      await s.t.run((ctx) => ctx.db.insert("messages", { conversation_id: s.conv, role: "user", tool_results: [{ tool_use_id: `r${i}`, content: "ok" }], timestamp: t + 2 * MIN } as any));
      await say(s, s.conv, t + 3 * MIN, { content: `worker ${i} done` }); // the tool round trip inside the report does not split it
    }
    expect((await read(s.asMe, s.conv, T0 + 3 * 60 * MIN))?.new_count).toBe(4);
  });

  test("a view shorter than the threshold is skipped and the earlier one is used", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await view(s.asMe, s.conv, T0 + 30 * MIN, T0 + 30 * MIN + VIEW_COUNTS_AFTER_MS - 1);
    await say(s, s.conv, T0 + 20 * MIN);
    const got = await read(s.asMe, s.conv, T0 + 60 * MIN);
    expect(got?.until).toBe(T0 + 10 * MIN);
    expect(got?.new_count).toBe(1);
  });

  test("a view of exactly the threshold counts", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + VIEW_COUNTS_AFTER_MS);
    await say(s, s.conv, T0 + MIN);
    expect((await read(s.asMe, s.conv, T0 + 5 * MIN))?.until).toBe(T0 + VIEW_COUNTS_AFTER_MS);
  });

  test("no qualifying earlier view means no divider", async () => {
    const s = await seed();
    await say(s, s.conv, T0 + MIN);
    expect(await read(s.asMe, s.conv, T0 + 5 * MIN)).toBeNull();
    await view(s.asMe, s.conv, T0 + 2 * MIN, T0 + 2 * MIN + 1_000);
    expect(await read(s.asMe, s.conv, T0 + 5 * MIN)).toBeNull();
  });

  test("the view that is open now is ignored: the divider is about the previous visit", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN);
    await say(s, s.conv, T0 + 20 * MIN);
    await open(s.asMe, s.conv, T0 + 30 * MIN);
    const got = await read(s.asMe, s.conv, T0 + 30 * MIN + 2_000); // under VIEW_COUNTS_AFTER_MS: too short to count
    expect(got).toEqual({ until: T0 + 10 * MIN, surface: "desktop", new_count: 1, more: false });
  });

  test("a tab that went A -> B -> A inside the report throttle has a long-open row of its own: it is this visit, not the one before", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 10 * MIN, "win-1", "desktop"); // yesterday's visit
    // Back on this session the next day: the tab left it and returned within the
    // 2s throttle, so it never reported leaving, and this row has been open since.
    const back = T0 + 23 * 60 * MIN;
    for (let t = back; t <= back + 3 * MIN; t += 30_000) await open(s.asMe, s.conv, t, "win-1", "desktop");
    await say(s, s.conv, back + MIN); // replies the person watched arrive
    await say(s, s.conv, back + 3 * MIN + 5_000);
    expect(await read(s.asMe, s.conv, back + 3 * MIN + 10_000, "win-1")).toBeNull();
    // Another device opening it still gets the line: for it the tab's row is a visit that ended at its last confirmation.
    expect(await read(s.asMe, s.conv, back + 3 * MIN + 10_000, "phone-1")).toEqual({ until: back + 3 * MIN, surface: "desktop", new_count: 1, more: false });
  });

  test("nothing new since the last view means no divider", async () => {
    const s = await seed();
    await say(s, s.conv, T0 + MIN);
    await view(s.asMe, s.conv, T0 + 2 * MIN, T0 + 10 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toBeNull();
  });

  test("a view on another device counts, and the latest end wins over the latest start", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + 30 * MIN, "win-1", "desktop");
    await view(s.asMe, s.conv, T0 + 10 * MIN, T0 + 20 * MIN, "phone-1", "ios");
    await say(s, s.conv, T0 + 40 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toMatchObject({ until: T0 + 30 * MIN, surface: "desktop" });
    // Later, the phone is the last place the session was read.
    await view(s.asMe, s.conv, T0 + 50 * MIN, T0 + 55 * MIN, "phone-1", "ios");
    await say(s, s.conv, T0 + 58 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 2 * 60 * MIN)).toMatchObject({ until: T0 + 55 * MIN, surface: "ios", new_count: 1 });
  });

  test("only the caller's own views are read: a teammate's visit gives the caller no point, and vice versa", async () => {
    const s = await seed();
    await view(s.asMate, s.conv, T0, T0 + 10 * MIN, "mate-1", "web");
    await say(s, s.conv, T0 + 20 * MIN);
    // The owner never opened it: no point, whatever the teammate did.
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toBeNull();
    // Each person gets their own starting point.
    await view(s.asMe, s.conv, T0 + 25 * MIN, T0 + 35 * MIN);
    await say(s, s.conv, T0 + 40 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toMatchObject({ until: T0 + 35 * MIN, new_count: 1 });
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toMatchObject({ until: T0 + 10 * MIN, surface: "web", new_count: 1 }); // 20 and 40 are one turn
  });

  test("a session the caller cannot open, and a signed-out caller, get nothing", async () => {
    const s = await seed();
    await view(s.asMe, s.solo, T0, T0 + 10 * MIN);
    await say(s, s.solo, T0 + 20 * MIN);
    expect(await read(s.asMe, s.solo, T0 + 60 * MIN)).toMatchObject({ new_count: 1 });
    expect(await read(s.asMate, s.solo, T0 + 60 * MIN)).toBeNull();
    at(T0 + 60 * MIN);
    expect(await s.t.query(api.sessionViews.previousVisitOf, { conversation_id: s.solo })).toBeNull();
  });

  test("access is checked on the read: rows from when the caller could open the session give nothing once they cannot", async () => {
    const s = await seed();
    await view(s.asMate, s.conv, T0, T0 + 10 * MIN, "mate-1", "web");
    await say(s, s.conv, T0 + 20 * MIN);
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toMatchObject({ until: T0 + 10 * MIN, new_count: 1 });
    // The owner makes it private: the mate's rows are still there, the session is not theirs to read.
    await s.t.run((ctx) => ctx.db.patch(s.conv, { is_private: true, team_visibility: undefined }));
    expect(await s.t.run((ctx) => ctx.db.query("session_views").collect())).toHaveLength(1);
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toBeNull();
    // Shared again, but the mate left the team.
    await s.t.run(async (ctx) => {
      await ctx.db.patch(s.conv, { is_private: false, team_visibility: "full" });
      for (const m of await ctx.db.query("team_memberships").collect()) if (m.user_id === s.mate) await ctx.db.delete(m._id);
    });
    expect(await read(s.asMate, s.conv, T0 + 60 * MIN)).toBeNull();
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toBeNull(); // the owner never viewed it
  });

  test("another device's open row is a visit that ended at its last confirmation; the asking client's own open row ends now", async () => {
    const s = await seed();
    const before = T0 - 2 * 60 * MIN + 6 * MIN;
    await view(s.asMe, s.conv, T0 - 2 * 60 * MIN, before, "win-1", "desktop"); // an older visit
    // The laptop shows it from T0 and stays focused while the person walks off, a heartbeat every 30s.
    for (let t = T0; t <= T0 + 15 * MIN; t += 30_000) await open(s.asMe, s.conv, t, "win-1", "desktop");
    // The phone opens it, and something arrives after the laptop's last heartbeat.
    await open(s.asMe, s.conv, T0 + 15 * MIN, "phone-1", "ios");
    await say(s, s.conv, T0 + 15 * MIN + 1_000);
    const now = T0 + 15 * MIN + 2_000;
    expect(await read(s.asMe, s.conv, now, "phone-1")).toEqual({ until: T0 + 15 * MIN, surface: "desktop", new_count: 1, more: false });
    // An older client sends no id, so every open row is its own visit: the divider falls back to the visit before.
    expect(await read(s.asMe, s.conv, now)).toMatchObject({ until: before, new_count: 1 });
    // The laptop asking: its own open row ends now, so nothing came after it; the phone's has only just opened (too short to count).
    expect(await read(s.asMe, s.conv, now, "win-1")).toBeNull();
  });

  test("a client's own row that went stale is the visit it just came back from", async () => {
    const s = await seed();
    await open(s.asMe, s.conv, T0, "phone-1", "ios");
    await open(s.asMe, s.conv, T0 + 30_000, "phone-1", "ios");
    await say(s, s.conv, T0 + 10 * MIN);
    // The phone slept for ten minutes: its row is still open in the log, and stale.
    expect(await read(s.asMe, s.conv, T0 + 11 * MIN, "phone-1")).toEqual({ until: T0 + 30_000, surface: "ios", new_count: 1, more: false });
  });

  test("a scan that read only tool-only rows still marks the stop, with the count unknown", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + MIN);
    await s.t.run(async (ctx) => {
      for (let i = 0; i < 400; i++) {
        await ctx.db.insert("messages", { conversation_id: s.conv, role: "assistant", timestamp: T0 + 2 * MIN + i, tool_calls: [{ id: "t1", name: "Read", input: "{}" }] } as any);
      }
    });
    await say(s, s.conv, T0 + 30 * MIN);
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toEqual({ until: T0 + MIN, surface: "desktop", new_count: 0, more: true });
  });

  test("the count stops at 99 and says there are more", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + MIN);
    for (let i = 0; i < 60; i++) {
      await say(s, s.conv, T0 + 2 * MIN + 2 * i);
      await prompt(s, s.conv, T0 + 2 * MIN + 2 * i + 1, s.mate); // a turn each: the prompt between them
    }
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toMatchObject({ new_count: 99, more: true });
  });

  test("a scan that ran out of rows says the count is a floor, even when the rows it read were mostly tool-only", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + MIN);
    const tool = { content: undefined, tool_calls: [{ id: "t1", name: "Read", input: "{}" }] };
    // A teammate's prompt falls between each two replies with text, so each reply is its own turn.
    const rows = async (c: Seed, conv: Id<"conversations">, n: number) => c.t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", timestamp: T0 + 2 * MIN + 2 * i, ...(i % 33 === 0 ? { content: "done" } : tool) } as any);
        if (i % 33 === 16) await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: "next?", nav_prompt: true, from_user_id: c.mate, timestamp: T0 + 2 * MIN + 2 * i + 1 } as any);
      }
    });
    await rows(s, s.conv, 1000);
    // The first 300 rows in time are read: assistant rows 0 to 290 and the 9 prompts among them, so 9 prompts and 9 turns with text. The other 709 rows were never read.
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toMatchObject({ new_count: 18, more: true });
    // Fewer rows than the scan reads: exact, no plus.
    const few = await seed();
    await view(few.asMe, few.conv, T0, T0 + MIN);
    await rows(few, few.conv, 200);
    expect(await read(few.asMe, few.conv, T0 + 60 * MIN)).toMatchObject({ new_count: 13, more: false }); // 6 prompts, 7 turns
  });

  test("a scan bounded by bytes, not rows, also says there is more", async () => {
    const s = await seed();
    await view(s.asMe, s.conv, T0, T0 + MIN);
    // Four 500 KB replies, a prompt between each two: the walk stops before the fourth, past its byte budget, having read three replies and two prompts.
    for (let i = 0; i < 4; i++) {
      await say(s, s.conv, T0 + 2 * MIN + 2 * i, { content: "x".repeat(500_000) });
      if (i < 3) await prompt(s, s.conv, T0 + 2 * MIN + 2 * i + 1, s.mate);
    }
    expect(await read(s.asMe, s.conv, T0 + 60 * MIN)).toMatchObject({ new_count: 5, more: true });
  });
});


describe("previousVisit (the read rule)", () => {
  const row = (since: number, until: number | undefined, seen_at = until ?? since, surface = "web") =>
    ({ conversation_id: "c" as Id<"conversations">, since, seen_at, until, surface });
  test("an open row counts only for a client that names itself, and for that client's own row it ends now", () => {
    const open = { ...row(T0, undefined, T0 + MIN), client_id: "a" };
    expect(previousVisit([open], T0 + MIN + 10_000)).toBeNull();
    // Its own row ends now: a long-open one leaves nothing after it, a just-opened one is too short.
    expect(previousVisit([open], T0 + MIN + 10_000, "a")).toEqual({ until: T0 + MIN + 10_000, surface: "web" });
    expect(previousVisit([{ ...row(T0, undefined, T0 + 1_000), client_id: "a" }], T0 + 2_000, "a")).toBeNull();
    expect(previousVisit([open], T0 + MIN + 10_000, "b")).toEqual({ until: T0 + MIN, surface: "web" });
    // Too short to count, however it ends.
    expect(previousVisit([{ ...open, seen_at: T0 + 1_000 }], T0 + 10_000, "b")).toBeNull();
  });
  test("an open row whose client went quiet counts, ending at its last confirmation", () => {
    expect(previousVisit([row(T0, undefined, T0 + MIN)], T0 + 10 * MIN)).toEqual({ until: T0 + MIN, surface: "web" });
    expect(previousVisit([row(T0, undefined, T0 + MIN)], T0 + MIN + 10_000)).toBeNull();
  });
});
