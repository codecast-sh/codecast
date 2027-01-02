// The session overview from the client's touch to the row it reads. The model
// is a stubbed Messages API, never a real call.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { CODECAST_EVENTS } from "@codecast/shared/analytics";
import { validateEvent } from "@platform/analytics/catalog";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { CHAPTER_CHARS, MAX_CHAPTERS, NOTES_CHARS, RECENT_CHARS, SAID_CHARS, costOfLines } from "./lib/sessionNarrative";
import { READY_RATE, SESSION_RATE } from "./sessionNarratives";
import { stampPriorOwnerPage } from "./ownerAttribution";
import { supersedeApiErrorBanners } from "./messages";
import { BUSY_MESSAGES, IDLE_WAIT_MS, READY_WAIT_MS, scheduleNarrativeRefresh, VIEWED_MS } from "./lib/sessionNarrativeTrigger";
import { deleteSessionAsOwner } from "./sessionDelete";
import { quiet } from "./scheduledJobs.testkit";

setDefaultTimeout(30_000);
const S0 = Date.now() - 3 * 60 * 60_000;
const realFetch = globalThis.fetch;
const realKey = process.env.ANTHROPIC_API_KEY;
let prompts: string[] = [];
let overview: Record<string, unknown> | null = {};
/** Runs once, while the model is writing. */
let meanwhile: (() => Promise<unknown>) | null = null;
const OVERVIEW = { working: "", about: "A mute button for the player.", steps: [{ ask: "Add a mute button", ask_n: 1, story: [{ text: "The player had none.", n: 1 }, { text: "The button works.", n: 2 }], end: "done" }], left: [{ text: "Put it live.", n: 2 }], headline: "The mute button works.", detail: "", needs: "", now_n: 2 };

/** The test's own backend. */
let backend: ReturnType<typeof convexTest> | null = null;

beforeEach(() => {
  prompts = [];
  overview = OVERVIEW;
  meanwhile = null;
  process.env.ANTHROPIC_API_KEY = "test-key";
  globalThis.fetch = (async (url: unknown, init: { body: string }) => {
    if (!String(url).endsWith("/v1/messages")) return new Response("{}");
    const prompt = JSON.parse(init.body).messages[0].content as string;
    prompts.push(prompt);
    const now = meanwhile;
    meanwhile = null;
    await now?.();
    const first = Number(prompt.match(/\[(\d+) · /)?.[1]);
    const text = prompt.endsWith("Write the notes.") ? JSON.stringify({ notes: [{ n: first, text: `Stretch from ${first}.` }] }) : overview ? JSON.stringify(overview) : "no";
    return new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text }] }));
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  // A look left over would write its overview into the next test's prompts.
  const t = backend;
  backend = null;
  if (t) await quiet(t);
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = realKey;
});

async function seed(opts: { feature?: boolean; long?: number } = {}) {
  if (backend) await quiet(backend);
  const t = convexTest(schema, allModules);
  backend = t;
  const ids = await t.run(async (ctx) => {
    const [owner, mate, stranger] = await Promise.all(["Owner", "Mate", "Stranger"].map((name) => ctx.db.insert("users", { name } as any)));
    const team = await ctx.db.insert("teams", { name: "Team", ...(opts.feature === false ? {} : { features: { session_overview: true } }) } as any);
    for (const user of [owner, mate]) await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    const rows = [
      { role: "user", content: "Add a mute button.", from_user_id: mate },
      { role: "assistant", content: "It is in. ![shot](https://example.com/a.png)" },
      ...Array.from({ length: opts.long ?? 0 }, (_, i) => ({ role: i % 50 ? "assistant" : "user", content: `${i} ${"x".repeat(990)}` })),
    ];
    const conv = await ctx.db.insert("conversations", { user_id: owner, agent_type: "claude_code", started_at: S0, updated_at: S0 + 100, message_count: rows.length, status: "active", session_id: "s1", title: "Mute", is_private: false, team_id: team, team_visibility: "full" } as any);
    const messages: Id<"messages">[] = [];
    for (const [i, r] of rows.entries()) messages.push(await ctx.db.insert("messages", { conversation_id: conv, timestamp: S0 + i, message_uuid: `u${i + 1}`, ...r } as any));
    return { owner, mate, stranger, conv, messages };
  });
  const as = (u: Id<"users">) => t.withIdentity({ subject: `${u}|test` });
  return {
    t, ...ids,
    touch: (u: Id<"users">) => as(u).mutation((api as any).sessionNarrativeAsk.touch, { conversation_id: ids.conv }),
    read: (u: Id<"users">) => as(u).query((api as any).sessionNarratives.forConversation, { conversation_id: ids.conv }),
    refresh: () => t.mutation((internal as any).sessionNarratives.refresh, { conversation_id: ids.conv }),
    row: () => t.run((ctx) => ctx.db.query("session_narratives").first()),
    record: () => t.run((ctx) => ctx.db.query("session_narrative_records").first()),
    remove: (uuid: string) => as(ids.owner).mutation((api as any).messages.deleteMessagesByUuid, { conversation_id: ids.conv, message_uuids: [uuid] }),
    sync: (m: object) => as(ids.owner).mutation((api as any).messages.addMessages, { conversation_id: ids.conv, messages: [m] }),
    patchRow: (p: object) => t.run(async (ctx) => ctx.db.patch((await ctx.db.query("session_narratives").first())!._id, p as any)),
    add: (rows: Array<{ role: string; content: string }>) => t.run(async (ctx) => {
      const c = (await ctx.db.get(ids.conv))!;
      for (const [i, r] of rows.entries()) await ctx.db.insert("messages", { conversation_id: ids.conv, timestamp: Date.now() - 60_000 + i, ...r } as any);
      await ctx.db.patch(ids.conv, { message_count: c.message_count + rows.length, updated_at: Date.now() - 60_000 });
    }),
    settled: async () => {
      await quiet(t);
      const r = await t.run((ctx) => ctx.db.query("session_narratives").first());
      if (!r || r.status === "pending") throw new Error("never settled");
      return r;
    },
  };
}

describe("session overview", () => {
  test("off by default: a look writes nothing and reads nothing", async () => {
    const s = await seed({ feature: false });
    expect(await s.touch(s.owner)).toEqual({ ok: false });
    expect(await s.read(s.owner)).toBeNull();
    expect(prompts).toHaveLength(0);
  });

  test("the first look writes it once, tied to the messages, and everyone who may read the session reads the same one", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.touch(s.mate);
    await s.settled();
    expect(prompts).toHaveLength(1);
    const seen = await s.read(s.mate);
    expect(seen).toEqual(await s.read(s.owner));
    expect(seen.narrative.headline).toBe("The mute button works.");
    expect(seen.narrative.steps[0]).toMatchObject({ asked: { message_id: s.messages[0], at: S0, from: "person", by: s.mate }, shown: { message_id: s.messages[1] }, image: "https://example.com/a.png" });
    expect(seen.narrative.steps[0].story).toEqual([{ text: "The player had none.", message_id: s.messages[0], at: S0 }, { text: "The button works.", message_id: s.messages[1], at: S0 + 1 }]);
    expect(seen.narrative.steps[0].outcome).toBe("The player had none. The button works.");
    expect(seen.narrative.left).toEqual([{ text: "Put it live.", message_id: s.messages[1], at: S0 + 1 }]);
    expect(await s.read(s.stranger)).toBeNull();
    expect(await s.touch(s.stranger)).toEqual({ ok: false });
  });

  test("nothing new asks nothing; news after a settled turn rewrites it from the messages and what it said before", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    await s.touch(s.owner);
    await s.refresh();
    expect(prompts).toHaveLength(1);
    await s.add([{ role: "user", content: "Make it red." }, { role: "assistant", content: "Red now." }]);
    await s.patchRow({ written_at: Date.now() - 60 * 60_000 });
    overview = { ...OVERVIEW, headline: "The button is red.", now_n: 4 };
    await s.refresh();
    expect((await s.row())?.narrative?.headline).toBe("The mute button works.");
    expect((await s.settled()).narrative?.headline).toBe("The button is red.");
    expect(prompts[1]).toContain("Make it red.");
    expect(prompts[1]).toContain("The mute button works.");
  });

  test("a step's picture keeps its own message when the story goes on after it", async () => {
    const s = await seed();
    await s.add([{ role: "assistant", content: "It is live." }]);
    overview = { ...OVERVIEW, steps: [{ ...OVERVIEW.steps[0], story: [{ text: "The button works.", n: 2 }, { text: "It is live.", n: 3 }] }] };
    await s.touch(s.owner);
    const step = (await s.settled()).narrative!.steps[0];
    expect(step.image).toBe("https://example.com/a.png");
    expect(step.pictured?.message_id).toBe(s.messages[1]);
    expect(step.shown.message_id).not.toBe(s.messages[1]);
  });

  test("an overview from before the story was told is written again at the next look, though nothing new was said", async () => {
    const s = await seed();
    await s.touch(s.owner);
    const { narrative } = await s.settled();
    await s.patchRow({ narrative: { ...narrative, left: undefined, steps: narrative!.steps.map(({ story: _story, ...step }) => step) } });
    await s.touch(s.owner);
    expect((await s.settled()).narrative?.steps[0].story).toHaveLength(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain("<previous>");
    await s.touch(s.owner);
    expect(prompts).toHaveLength(2);
  });

  test("an earlier overview without any steps is written again once, though the new one has none either", async () => {
    const s = await seed();
    await s.touch(s.owner);
    const { narrative } = await s.settled();
    await s.patchRow({ narrative: { ...narrative, left: undefined, steps: [] } });
    overview = { ...OVERVIEW, steps: [], left: [] };
    await s.touch(s.owner);
    expect((await s.settled()).narrative).toMatchObject({ steps: [], left: [] });
    await s.touch(s.owner);
    await s.refresh();
    expect(prompts).toHaveLength(2);
  });

  test("a session nobody has open any more is left alone for now", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    await s.add([{ role: "user", content: "Make it red." }]);
    await s.patchRow({ written_at: Date.now() - 60 * 60_000, viewed_at: Date.now() - VIEWED_MS - 1 });
    await s.refresh();
    expect((await s.row())?.status).toBe("ready");
    expect(prompts).toHaveLength(1);
  });

  // A person wrote in it and nobody has its overview open.
  const followed = async (opts: Parameters<typeof seed>[0] = {}, patch: object = {}) => {
    const s = await seed(opts);
    const patchConv = (p: object) => s.t.run((ctx) => ctx.db.patch(s.conv, p as any));
    await patchConv({ last_person_turn_at: S0, ...patch });
    return { ...s, patchConv, prepare: (u: Id<"users">) => s.t.withIdentity({ subject: `${u}|test` }).mutation((api as any).sessionNarrativeAsk.prepare, { conversation_ids: [s.conv] }) };
  };

  test("a session a person wrote in has its overview written when the turn ends, before anyone opens it", async () => {
    const s = await followed();
    await s.t.run((ctx) => scheduleNarrativeRefresh(ctx as any, s.conv));
    expect((await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).map((f) => f.name)).toEqual(["sessionNarratives:refresh"]);
    await s.refresh();
    expect((await s.settled()).narrative?.headline).toBe("The mute button works.");
    expect(await s.read(s.mate)).toMatchObject({ status: "ready" });
    // The agent going on by itself is written up seldom; a person's next message is written up with its turn.
    await s.add([{ role: "assistant", content: "Tidied up." }]);
    await s.patchRow({ written_at: Date.now() - 60 * 60_000 });
    await s.refresh();
    expect(prompts).toHaveLength(1);
    await s.patchRow({ written_at: Date.now() - READY_WAIT_MS - 1 });
    await s.refresh();
    await s.settled();
    expect(prompts).toHaveLength(2);
    await s.add([{ role: "user", content: "Make it red." }]);
    await s.patchRow({ written_at: Date.now() - 60 * 60_000 });
    await s.patchConv({ last_person_turn_at: Date.now() - 30_000 });
    await s.refresh();
    await s.settled();
    expect(prompts).toHaveLength(3);
  });

  test("a request sent while the overview was being written is written up after it, though its turn ended first", async () => {
    const s = await followed();
    meanwhile = async () => {
      await s.add([{ role: "user", content: "Make it red." }, { role: "assistant", content: "It is red." }]);
      await s.patchConv({ last_person_turn_at: Date.now() - 60_000 });
      await s.refresh();
    };
    await s.prepare(s.owner);
    const row = await s.settled();
    expect(prompts).toHaveLength(1);
    expect(row.written_count).toBe(2);
    // Finished after the request was sent, and without it: the look that follows books the next write.
    const booked = (await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name === "sessionNarratives:refresh" && f.state.kind === "pending");
    expect(booked.map((f) => Math.round((f.scheduledTime - row.written_at!) / 60_000))).toEqual([4]);
    await s.patchRow({ written_at: Date.now() - 5 * 60_000 });
    await s.refresh();
    expect((await s.settled()).written_count).toBe(4);
    expect(prompts[1]).toContain("Make it red.");
  });

  test("nothing is written ahead for a worker, a run's log, a closed session, or a workspace without the overview", async () => {
    for (const patch of [{ is_subagent: true }, { is_workflow_sub: true }, "run log" as const, { inbox_dismissed_at: 1 }, { inbox_killed_at: 1 }]) {
      const s = await followed({}, typeof patch === "string" ? {} : patch);
      if (patch === "run log") await s.t.run(async (ctx) => {
        const run = await ctx.db.insert("workflow_runs", { user_id: s.owner, status: "running", node_statuses: [], created_at: 1 } as any);
        await ctx.db.patch(s.conv, { is_workflow_primary: true, workflow_run_id: run } as any);
      });
      await s.t.run((ctx) => scheduleNarrativeRefresh(ctx as any, s.conv));
      expect(await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
      await s.refresh();
      expect(await s.row()).toBeNull();
    }
    const off = await followed({ feature: false });
    await off.refresh();
    await off.prepare(off.owner);
    expect(await off.row()).toBeNull();
    expect(prompts).toHaveLength(0);
  });

  test("a worker or a flow's station that stands alone in the inbox has one: taken up by a person, owned by one, or let go of by its lead", async () => {
    for (const nested of [{ is_subagent: true }, { is_workflow_sub: true }]) {
      for (const own of [{ inbox_adopted_at: 5 }, { parent_released_at: 5 }, { owner_user_id: "owner" }]) {
        prompts = [];
        const s = await followed({}, nested);
        await s.patchConv("owner_user_id" in own ? { owner_user_id: s.owner } : own);
        await s.prepare(s.owner);
        expect((await s.settled()).status).toBe("ready");
        expect(prompts).toHaveLength(1);
      }
    }
  });

  test("a session no person wrote in lately, or ever, has one too, written again once a day at most", async () => {
    for (const last_person_turn_at of [undefined, Date.now() - 30 * 24 * 60 * 60_000]) {
      prompts = [];
      const s = await followed({}, { last_person_turn_at });
      await s.refresh();
      expect((await s.settled()).narrative?.headline).toBe("The mute button works.");
      await s.add([{ role: "assistant", content: "Tidied up." }]);
      await s.patchRow({ written_at: Date.now() - READY_WAIT_MS - 1 });
      await s.refresh();
      expect(prompts).toHaveLength(1);
      await s.patchRow({ written_at: Date.now() - IDLE_WAIT_MS - 1 });
      await s.refresh();
      await s.settled();
      expect(prompts).toHaveLength(2);
    }
  });

  test("it is ready for a person who has the panel closed", async () => {
    const s = await followed();
    await s.t.run((ctx) => ctx.db.insert("client_state", { user_id: s.owner, ui: { overview_open: false }, updated_at: 1 } as any));
    await s.prepare(s.owner);
    await s.settled();
    expect(prompts).toHaveLength(1);
    await s.add([{ role: "user", content: "Make it red." }]);
    await s.patchConv({ last_person_turn_at: Date.now() - 30_000 });
    await s.patchRow({ written_at: Date.now() - 60 * 60_000 });
    await s.refresh();
    await s.settled();
    expect(prompts).toHaveLength(2);
  });

  test("an agent that is hardly ever between turns is written up in the middle of one, seldom", async () => {
    const s = await followed({ long: BUSY_MESSAGES });
    await s.t.run((ctx) => ctx.db.insert("managed_sessions", { session_id: "s1", user_id: s.owner, conversation_id: s.conv, pid: 1, started_at: S0, last_heartbeat: Date.now(), agent_status: "working" } as any));
    await s.prepare(s.owner);
    expect((await s.settled()).narrative).toBeDefined();
    const before = prompts.length;
    await s.add(Array.from({ length: BUSY_MESSAGES }, () => ({ role: "assistant", content: "Going on." })));
    await s.patchConv({ last_person_turn_at: Date.now() - 30_000 });
    await s.patchRow({ written_at: Date.now() - 60 * 60_000 });
    await s.refresh();
    expect(prompts).toHaveLength(before);
    await s.patchRow({ written_at: Date.now() - READY_WAIT_MS - 1 });
    await s.refresh();
    await s.settled();
    expect(prompts.length).toBeGreaterThan(before);
  });

  // What the next calls to the model meet, one each, before it answers again.
  const failing = (fails: Array<"dropped" | "refused" | "fine">) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      const how = String(url).endsWith("/v1/messages") ? fails.shift() : undefined;
      if (how === "dropped") throw new Error("dropped");
      if (how === "refused") return new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "refusal", usage: { input_tokens: 10, output_tokens: 0 }, content: [] }));
      return real(url as string, init);
    }) as unknown as typeof fetch;
  };

  test("a dropped call is made again within the write", async () => {
    const s = await followed();
    failing(["dropped"]);
    await s.prepare(s.owner);
    expect((await s.settled()).status).toBe("ready");
  });

  test("when one stretch of a long session gets no notes, those before it are kept and the next write goes on from them", async () => {
    const s = await followed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    failing(["fine", "refused"]);
    await s.prepare(s.owner);
    expect(await s.settled()).toMatchObject({ status: "failed", error_code: "MODEL_FAILED" });
    const kept = (await s.record())!;
    expect(kept.notes.map((n) => n.text)).toEqual(["Stretch from 1."]);
    const before = prompts.length;
    // The model would not write it, so nothing asks again at once; a look does, later.
    await s.prepare(s.owner);
    expect((await s.row())?.status).toBe("failed");
    await s.patchRow({ asked_at: Date.now() - READY_WAIT_MS - 1 });
    await s.prepare(s.owner);
    expect((await s.settled()).status).toBe("ready");
    expect(prompts.slice(before).filter((p) => p.includes("[1 · ") && p.endsWith("Write the notes."))).toEqual([]);
    expect(prompts.at(-1)).toContain("Stretch from 1.");
  });

  test("a write the model could not be reached for is tried again by the next look", async () => {
    const s = await followed();
    failing(["dropped", "dropped"]);
    await s.prepare(s.owner);
    expect(await s.settled()).toMatchObject({ status: "failed", error_code: "MODEL_UNREACHED" });
    await s.patchRow({ asked_at: Date.now() - 6 * 60_000 });
    await s.prepare(s.owner);
    expect((await s.settled()).status).toBe("ready");
  });

  test("a turn still running is left to end before anything is written ahead", async () => {
    const s = await followed();
    const live = await s.t.run((ctx) => ctx.db.insert("managed_sessions", { session_id: "s1", user_id: s.owner, conversation_id: s.conv, pid: 1, started_at: S0, last_heartbeat: Date.now(), agent_status: "working" } as any));
    await s.prepare(s.owner);
    expect((await s.row())?.narrative).toBeUndefined();
    await s.t.run((ctx) => ctx.db.patch(live, { agent_status: "idle" } as any));
    await s.refresh();
    await s.settled();
    expect(prompts).toHaveLength(1);
  });

  test("a client asks for the ones it may open next, and reads only those it may read", async () => {
    const s = await followed();
    const many = (u: Id<"users">) => s.t.withIdentity({ subject: `${u}|test` }).query((api as any).sessionNarratives.forMany, { conversation_ids: [s.conv] });
    expect(await many(s.mate)).toEqual([]);
    await s.prepare(s.stranger);
    expect(await s.row()).toBeNull();
    await s.prepare(s.mate);
    await s.settled();
    expect(await many(s.mate)).toMatchObject([{ conversation_id: s.conv, covers: 2, narrative: { headline: "The mute button works." } }]);
    expect(await many(s.stranger)).toEqual([]);
    // Nobody signed in is told nothing, rather than that there are none.
    expect(await s.t.query((api as any).sessionNarratives.forMany, { conversation_ids: [s.conv] })).toBeNull();
    // Its words were deleted, so the overview made from them is no longer among the answers.
    await s.remove("u1");
    expect(await many(s.mate)).toEqual([]);
  });

  test("an overview in the old form is written again ahead, though nothing was said since", async () => {
    const s = await followed();
    await s.prepare(s.owner);
    const full = (await s.settled()).narrative!;
    await s.patchRow({ narrative: { ...full, steps: full.steps.map(({ story, ...rest }: any) => rest), left: undefined }, written_at: Date.now() });
    const many = () => s.t.withIdentity({ subject: `${s.owner}|test` }).query((api as any).sessionNarratives.forMany, { conversation_ids: [s.conv] });
    expect(await many()).toMatchObject([{ covers: 0 }]);
    await s.prepare(s.owner);
    await s.settled();
    expect(await many()).toMatchObject([{ covers: 2 }]);
    expect(prompts).toHaveLength(2);
  });

  test("one person's sessions take only so many writes ahead in a day", async () => {
    const s = await followed();
    await s.t.run((ctx) => ctx.db.insert("ip_rate_limits", { key: `overview-ready:${s.owner}`, count: READY_RATE.max, window_start: Date.now() } as any));
    await s.prepare(s.owner);
    expect((await s.row())?.status).toBe("ready");
    expect(prompts).toHaveLength(0);
  });

  test("an encrypted message never reaches the model", async () => {
    const s = await seed();
    await s.t.run(async (ctx) => { await ctx.db.insert("messages", { conversation_id: s.conv, timestamp: S0 + 50, role: "user", content: "the sealed words", is_encrypted: true, encrypted_content: "sealed bytes" } as any); });
    await s.touch(s.owner);
    await s.settled();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Add a mute button.");
    expect(prompts[0]).not.toContain("sealed");
  });

  test("a failed write keeps the overview it had and is not retried at once", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    await s.add([{ role: "user", content: "Make it red." }]);
    await s.patchRow({ written_at: 1 });
    overview = null;
    await s.touch(s.owner);
    const row = await s.settled();
    expect(row).toMatchObject({ status: "failed", error_code: "UNREADABLE", narrative: { headline: "The mute button works." } });
    await s.touch(s.owner);
    expect(prompts).toHaveLength(2);
  });

  test("every model call is counted on the owner, a failed one too", async () => {
    const calls = async () => (await s.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name.startsWith("analytics")).map((f) => f.args[0] as any);
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS + RECENT_CHARS) / 1000) });
    await s.touch(s.mate);
    await s.settled();
    const written = await calls();
    expect(written.length).toBe(prompts.length);
    expect(new Set(written.map((c) => c.distinctId))).toEqual(new Set([String(s.owner)]));
    expect(written.map((c) => c.properties.kind).sort()).toEqual([...Array(prompts.length - 1).fill("notes"), "overview"]);
    expect(written[0].properties).toMatchObject({ ok: true, estimated: false, input_tokens: 10, output_tokens: 5 });
    for (const c of written) expect(validateEvent(CODECAST_EVENTS, c.event, c.properties).ok).toBe(true);

    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      if (String(url).endsWith("/v1/messages")) throw new Error("dropped");
      return real(url as string, init);
    }) as unknown as typeof fetch;
    const lost = await seed();
    await lost.touch(lost.owner);
    expect((await lost.settled()).status).toBe("failed");
    const [failed] = (await lost.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((f) => f.name.startsWith("analytics"));
    expect((failed.args[0] as any).properties).toMatchObject({ kind: "overview", ok: false, estimated: true, output_tokens: 0, error: "the model call failed" });
    expect((failed.args[0] as any).properties.input_tokens).toBeGreaterThan(100);
  });

  test("a long session is put into notes once; the next write reads the notes and only what came since", async () => {
    const long = Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000);
    const s = await seed({ long });
    await s.touch(s.owner);
    expect((await s.settled()).status).toBe("ready");
    const notes = prompts.filter((p) => p.endsWith("Write the notes."));
    expect(notes.length).toBeGreaterThan(0);
    const last = prompts.at(-1)!;
    expect(last).toContain("Stretch from 1.");
    expect(last).toContain("Add a mute button.");
    const record = await s.t.run((ctx) => ctx.db.query("session_narrative_records").first());
    // Every line is in exactly one place: the notes' stretches end where the raw lines begin.
    expect(last).toContain(`[${record!.n + 1} · `);
    const before = prompts.length;
    await s.add([{ role: "user", content: "One more thing." }]);
    await s.patchRow({ written_at: 1 });
    await s.touch(s.owner);
    await s.settled();
    expect(prompts).toHaveLength(before + 1);
    expect(prompts.at(-1)).toContain("One more thing.");
    expect(prompts.at(-1)).toContain("Stretch from 1.");
  });

  test("a request kept only as a note still names who sent it", async () => {
    const long = Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000);
    const s = await seed({ long });
    // Another agent's message opens the second stretch, so the note is all that is left of it.
    const second = CHAPTER_CHARS;
    await s.t.run(async (ctx) => {
      let used = 0;
      for (const m of await ctx.db.query("messages").collect()) {
        used += m.content!.length + 40;
        if (used < second * 0.5) continue;
        await ctx.db.patch(m._id, { role: "user", content: '<session-message from="jx7aaaa">Use the new icons.</session-message>' });
        break;
      }
    });
    const real = globalThis.fetch;
    let asked = 0;
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      const prompt = String(url).endsWith("/v1/messages") ? (JSON.parse(init.body).messages[0].content as string) : "";
      const at = Number(prompt.match(/\[(\d+) · session/)?.[1]);
      if (!prompt.endsWith("Write the notes.") || !at) return real(url as any, init as any);
      asked = at;
      overview = { ...OVERVIEW, steps: [{ ask: "Use the new icons", ask_n: at, outcome: "They are in.", outcome_n: at, end: "done" }], now_n: at };
      return new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: JSON.stringify({ notes: [{ n: at, text: "Another agent asked for the new icons." }] }) }] }));
    }) as unknown as typeof fetch;
    await s.touch(s.owner);
    const row = await s.settled();
    expect(asked).toBeGreaterThan(0);
    expect(row.narrative!.steps[0].asked.from).toBe("session");
  });

  test("a session too long to read whole says which stretch was left out, and still does on the next write", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * MAX_CHAPTERS + RECENT_CHARS) / 1000) + 800 });
    await s.touch(s.owner);
    const { skipped } = await s.settled();
    expect(skipped!.from).toBeLessThan(skipped!.to);
    await s.add([{ role: "user", content: "One more thing." }]);
    await s.patchRow({ written_at: 1 });
    await s.touch(s.owner);
    expect((await s.settled()).skipped).toEqual(skipped);
    expect((await s.read(s.owner)).skipped).toEqual(skipped);
  }, 60_000);

  test("one write takes only so many stretches: the next goes on from there, and the overview claims nothing it has not read", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS + RECENT_CHARS * 1.5) / 1000) });
    await s.touch(s.owner);
    const before = await s.settled();
    const from = prompts.length;
    await s.add(Array.from({ length: Math.ceil((CHAPTER_CHARS * MAX_CHAPTERS + RECENT_CHARS) / 1000) + 200 }, (_, i) => ({ role: "assistant", content: `later ${i} ${"x".repeat(990)}` })));
    await s.patchRow({ written_at: 1 });
    const partial: any[] = [];
    let live = true;
    const watch = (async () => {
      while (live) {
        await new Promise((d) => setTimeout(d, 5));
        const r = await s.row();
        const n = prompts.slice(from).filter((p) => p.endsWith("Write the notes.")).length;
        if (r && prompts.slice(from).every((p) => p.endsWith("Write the notes.")) && n >= MAX_CHAPTERS) partial.push(r);
      }
    })();
    await s.touch(s.owner);
    for (let i = 0; i < 400 && prompts.slice(from).every((p) => p.endsWith("Write the notes.")); i++) {
      await new Promise((d) => setTimeout(d, 20));
      await s.t.finishInProgressScheduledFunctions();
    }
    live = false;
    await watch;
    const row = await s.settled();
    expect(partial.length).toBeGreaterThan(0);
    for (const r of partial) expect(r).toMatchObject({ covered_at: before.covered_at, written_count: before.written_count });
    expect(row.skipped).toBeUndefined();
    expect(row.written_count).toBeGreaterThan(before.written_count!);
    const asked = prompts.slice(from);
    expect(asked.filter((p) => p.endsWith("Write the notes.")).length).toBeGreaterThan(MAX_CHAPTERS);
    expect(asked.filter((p) => !p.endsWith("Write the notes."))).toHaveLength(1);
    // No message was passed over between the two writes.
    for (const i of [0, 100, 300, 400]) expect(asked.filter((p) => p.includes(`later ${i} x`))).toHaveLength(1);
  }, 60_000);

  test("a record at its limit still writes, and stays at its limit", async () => {
    const long = Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000);
    const s = await seed({ long });
    await s.touch(s.owner);
    await s.settled();
    const opening = "The very first thing asked for, in full.";
    await s.t.run(async (ctx) => {
      const r = (await ctx.db.query("session_narrative_records").first())!;
      const said = [{ ...r.said[0], text: opening }, ...Array.from({ length: 400 }, (_, i) => ({ ...r.said[0], n: 2 + i, text: "y".repeat(800) }))];
      await ctx.db.patch(r._id, { said, notes: Array.from({ length: 1500 }, (_, i) => ({ ...r.notes[0], n: 2 + i, text: "z".repeat(150) })) });
    });
    await s.add(Array.from({ length: long }, (_, i) => ({ role: i % 9 ? "assistant" : "user", content: `more ${i} ${"x".repeat(990)}` })));
    await s.patchRow({ written_at: 1 });
    const from = prompts.length;
    await s.touch(s.owner);
    expect((await s.settled()).status).toBe("ready");
    const r = (await s.record())!;
    expect(costOfLines(r.said as any)).toBeLessThanOrEqual(SAID_CHARS);
    expect(r.notes.reduce((n, x) => n + 40 + x.text.length, 0)).toBeLessThanOrEqual(NOTES_CHARS);
    expect(r.said[0].text).toBe(opening);
    expect(prompts.at(-1)).toContain(opening);
    expect(prompts.at(-1)!.length).toBeLessThan(SAID_CHARS + NOTES_CHARS + CHAPTER_CHARS + RECENT_CHARS + 60_000);
    expect(prompts.length).toBeGreaterThan(from + 1);
  }, 60_000);

  test("a stretch with nothing worth noting does not stop the write", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      if (!String(url).endsWith("/v1/messages") || !JSON.parse(init.body).messages[0].content.endsWith("Write the notes.")) return real(url as any, init as any);
      return new Response(JSON.stringify({ type: "message", role: "assistant", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text: '{"notes":[]}' }] }));
    }) as unknown as typeof fetch;
    await s.touch(s.owner);
    expect((await s.settled()).status).toBe("ready");
    expect((await s.record())!.notes).toEqual([]);
  });

  test("a deleted message leaves both rows at the deletion, and the next overview is written without it or what was said before", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    await s.touch(s.owner);
    await s.settled();
    expect(JSON.stringify(await s.record())).toContain("Add a mute button.");
    await s.remove("u1");
    expect(await s.row()).toBeNull();
    expect(await s.record()).toBeNull();
    const from = prompts.length;
    overview = { ...OVERVIEW, steps: [], headline: "Written again." };
    await s.touch(s.owner);
    await s.settled();
    expect(prompts.length).toBeGreaterThan(from);
    for (const p of prompts.slice(from)) {
      expect(p).not.toContain("Add a mute button");
      expect(p).not.toContain("The mute button works.");
    }
  });

  test("a message deleted while a write reads it does not come back with that write", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    const real = globalThis.fetch;
    let open = () => {};
    let reached = () => {};
    const gate = new Promise<void>((done) => { open = done; });
    const asking = new Promise<void>((done) => { reached = done; });
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      if (String(url).endsWith("/v1/messages")) { reached(); await gate; }
      return real(url as any, init as any);
    }) as unknown as typeof fetch;
    await s.touch(s.owner);
    const running = (async () => { for (let i = 0; i < 20; i++) { await new Promise((d) => setTimeout(d, 10)); await s.t.finishInProgressScheduledFunctions(); } })();
    await asking;
    await s.remove("u1");
    open();
    await running;
    expect(prompts.length).toBeGreaterThan(0);
    expect(await s.row()).toBeNull();
    expect(await s.record()).toBeNull();
  });

  test("fewer messages than it was written from, by whichever path: nothing made from them is used or kept", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    await s.touch(s.owner);
    await s.settled();
    await s.t.run(async (ctx) => {
      await ctx.db.delete(s.messages[0]);
      await ctx.db.patch(s.conv, { message_count: (await ctx.db.get(s.conv))!.message_count - 1 });
    });
    const from = prompts.length;
    overview = { ...OVERVIEW, steps: [], headline: "Written again." };
    await s.touch(s.owner);
    expect((await s.row())?.narrative).toBeUndefined();
    expect(await s.record()).toBeNull();
    expect((await s.settled()).narrative?.headline).toBe("Written again.");
    for (const p of prompts.slice(from)) expect(p).not.toContain("mute button");
  });

  test("a rewritten message takes the overview with it; a reply still being written does not", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    const reply = (content: string) => s.sync({ message_uuid: "u2", role: "assistant", content, timestamp: S0 + 1 });
    await reply("It is in. ![shot](https://example.com/a.png) And tested.");
    expect((await s.row())?.narrative).toBeDefined();
    await reply("[removed]");
    expect(await s.row()).toBeNull();
    // Past what it was written from, a rewrite touches nothing it holds.
    await s.touch(s.owner);
    await s.settled();
    await s.sync({ message_uuid: "u9", role: "assistant", content: "Draft.", timestamp: Date.now() });
    await s.sync({ message_uuid: "u9", role: "assistant", content: "Final.", timestamp: Date.now() });
    expect((await s.row())?.narrative).toBeDefined();
  });

  test("an error banner taken back after a retry makes it due again and keeps the notes", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    const banner = "API Error: 529 Overloaded";
    await s.t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: s.conv, timestamp: S0 + 9000, role: "assistant", content: banner } as any);
      await ctx.db.patch(s.conv, { message_count: (await ctx.db.get(s.conv))!.message_count + 1 });
    });
    await s.touch(s.owner);
    const { written_count } = await s.settled();
    const removed = await s.t.run((ctx) => supersedeApiErrorBanners(ctx as any, s.conv, S0 + 9001));
    expect(removed).toBe(1);
    expect((await s.row())!.written_count).toBe(written_count! - 1);
    expect(await s.record()).not.toBeNull();
  });

  test("an error banner taken back while a write is in progress is not read as a deletion", async () => {
    const s = await seed({ long: Math.ceil((CHAPTER_CHARS * 2 + RECENT_CHARS * 1.5) / 1000) });
    await s.t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: s.conv, timestamp: S0 + 9000, role: "assistant", content: "API Error: 529 Overloaded" } as any);
      await ctx.db.patch(s.conv, { message_count: (await ctx.db.get(s.conv))!.message_count + 1 });
    });
    const real = globalThis.fetch;
    let open = () => {};
    let reached = () => {};
    const gate = new Promise<void>((done) => { open = done; });
    const asking = new Promise<void>((done) => { reached = done; });
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      if (String(url).endsWith("/v1/messages") && JSON.parse(init.body).messages[0].content.endsWith("Write the overview.")) { reached(); await gate; }
      return real(url as any, init as any);
    }) as unknown as typeof fetch;
    await s.touch(s.owner);
    const running = s.settled();
    await asking;
    await s.t.run(async (ctx) => {
      expect(await supersedeApiErrorBanners(ctx as any, s.conv, S0 + 9001)).toBe(1);
      await ctx.db.patch(s.conv, { message_count: (await ctx.db.get(s.conv))!.message_count - 1 });
    });
    open();
    const row = await running;
    expect(row.written_count).toBe((await s.t.run((ctx) => ctx.db.get(s.conv)))!.message_count);
    // settle looks again by itself, so a rewrite would already have run.
    expect(prompts.filter((p) => p.endsWith("Write the overview."))).toHaveLength(1);
    const from = prompts.length;
    await s.patchRow({ written_at: 1 });
    await s.touch(s.owner);
    expect(await s.row()).toMatchObject({ status: "ready", narrative: { headline: "The mute button works." } });
    expect(await s.record()).not.toBeNull();
    expect(prompts).toHaveLength(from);
  });

  test("a session handed to a new owner drops the overview that credited them", async () => {
    const s = await seed({ long: 5 });
    await s.touch(s.owner);
    await s.settled();
    await s.t.run((ctx) => stampPriorOwnerPage(ctx as any, { conversation_id: s.conv, user_id: s.owner, until: Date.now() }));
    expect(await s.row()).toBeNull();
  });

  test("one session takes only so many writes an hour, turn ends included", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    for (let i = 0; i < SESSION_RATE.max + 3; i++) {
      await s.add([{ role: "user", content: `Change ${i}.` }]);
      await s.patchRow({ written_at: 1 });
      await s.refresh();
      await s.settled();
    }
    expect(prompts).toHaveLength(SESSION_RATE.max);
    expect((await s.row())?.status).toBe("ready");
  });

  test("its rows go with the session", async () => {
    const s = await seed();
    await s.touch(s.owner);
    await s.settled();
    await s.t.run(async (ctx) => { await deleteSessionAsOwner(ctx as any, s.owner, s.conv); });
    for (let i = 0; i < 20; i++) { await new Promise((d) => setTimeout(d, 10)); await s.t.finishInProgressScheduledFunctions(); }
    expect(await s.row()).toBeNull();
  });
});
