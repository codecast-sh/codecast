// Starting a priority's orchestrator (dispatch createSession `orchestrator`,
// prioritySessions orchestratorStart / makeOrchestrator, lib/startBrief): the
// owner's first message from the goal line's composer is the one start, and it
// carries the brief. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { PRIORITY_SESSION_BRIEF, startLead } from "@codecast/shared/contracts/prioritySessionBrief";
import { ownText, typedWords } from "./lib/userSend";
import { deleteSessionAsOwner } from "./sessionDelete";
import { ADA, NOW, pri, ps, world } from "./prioritySessions.lifecycle.testkit";

setDefaultTimeout(60_000);

type W = Awaited<ReturnType<typeof world>>;
const as = (w: W, who: "ada" | "bea") => w.t.withIdentity({ subject: `${w[who]}|s` });
const start = async (w: W, session_id: string, extra: Record<string, unknown> = {}, who: "ada" | "bea" = "ada"): Promise<any> => {
  await as(w, who).mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "codex", session_id, project_path: "/Users/ada/code/app", priority: "pri-1", orchestrator: true, ...extra }] } as any);
  return w.t.run((ctx: any) => ctx.db.query("conversations").withIndex("by_session_id", (q: any) => q.eq("session_id", session_id)).first());
};
const send = (w: W, conv: Id<"conversations">, content: string, client_id: string) =>
  as(w, "ada").mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(conv), content, [], client_id] } as any);
const queued = (w: W, conv: Id<"conversations">): Promise<string[]> => w.t.run(async (ctx: any) =>
  (await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", conv)).collect()).map((m: any) => m.content));

describe("the first message starts it", () => {
  test("one start: private, persistent, Claude on Opus on the always-on host, filed at person strength, whatever the composer sent", async () => {
    const w = await world();
    const conv = await start(w, "stub-1", { visibility: "full", team: true, target_device_id: "dev-laptop", model: "gpt-5" });
    expect(conv).toMatchObject({ user_id: w.ada, agent_type: "claude_code", persistent: true, is_private: true, team_visibility: "private", team_id: w.acme, priority_id: w.p1, priority_set_by: "person", owner_device_id: "dev-host", title_is_custom: true });
    expect(conv.title).toContain("Goal pri-1");
    expect(String((await w.get(w.p1)).session_id)).toBe(String(conv._id));
    const commands: any[] = ((await w.t.run((ctx: any) => ctx.db.query("daemon_commands").collect())) as any[]).filter((c) => c.command === "start_session");
    expect(commands).toHaveLength(1);
    // It names no folder, so it carries home_ok: a remote host starts it in its home instead of dropping it.
    expect(JSON.parse(commands[0].args)).toMatchObject({ model: "opus", home_ok: true });
  });

  test("the first message carries the brief under the owner's words; a later one, and a resend, do not carry it again", async () => {
    const w = await world();
    const conv = await start(w, "stub-1");
    await send(w, conv._id, "Get the beta to ten people", "c1");
    await send(w, conv._id, "Get the beta to ten people", "c1");
    await send(w, conv._id, "and keep it small", "c2");
    const [first, second, ...rest] = await queued(w, conv._id);
    expect(rest).toEqual([]);
    expect(second).toBe("and keep it small");
    expect(first.startsWith('Get the beta to ten people\n\n# You are the session for Ada\'s priority "Goal pri-1"')).toBe(true);
    expect(first).toContain("Ada started it from the priority's goal line");
    expect(first).toContain("cast priorities show pri-1");
    expect(first).not.toMatch(/\{(person|title|id|origin)\}/);
    // Only her words count as typed.
    expect(startLead(first)).toBe("Get the beta to ten people");
    expect(ownText(first)).toBe("Get the beta to ten people");
    expect(typedWords(first)).toBe(6);
    expect(typedWords(PRIORITY_SESSION_BRIEF)).toBeNull();
  });

  test("a waking note before the first send is saved, not delivered: it starts nothing and the first message keeps the brief", async () => {
    const w = await world();
    const conv = await start(w, "stub-1");
    const tell = (text: string) => w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text, wake: true, source_kind: "listener", call_line: "cl-9:1" });
    expect(await tell("ten people is the bar")).toMatchObject({ delivered: false, session: { state: "none" } });
    expect(await queued(w, conv._id)).toEqual([]);
    await send(w, conv._id, "Ship it", "c1");
    expect(startLead((await queued(w, conv._id))[0])).toBe("Ship it");
    // Once that is on its way, a note follows it.
    expect(await tell("and by Friday")).toMatchObject({ delivered: true });
    expect((await queued(w, conv._id)).length).toBe(2);
    expect((await w.notes(w.p1)).map((n) => n.text)).toEqual(["ten people is the bar", "and by Friday"]);
  });

  test("a first message cancelled while it waits passes the brief to the corrected one", async () => {
    const w = await world();
    const conv = await start(w, "stub-1");
    await send(w, conv._id, "Ship ti", "c1");
    await as(w, "ada").mutation(api.dispatch.dispatch, { action: "cancelPendingMessage", args: [String(conv._id), { clientId: "c1" }] } as any);
    await send(w, conv._id, "Ship it", "c2");
    expect((await queued(w, conv._id)).map(startLead)).toEqual(["Ship ti", "Ship it"]);
  });

  test("a note queued behind a first message that is then cancelled neither starts it nor takes the brief", async () => {
    const w = await world();
    const conv = await start(w, "stub-1");
    await send(w, conv._id, "Ship ti", "c1");
    expect(await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "ten people is the bar", wake: true, source_kind: "listener", call_line: "cl-9:1" })).toMatchObject({ delivered: true });
    await as(w, "ada").mutation(api.dispatch.dispatch, { action: "cancelPendingMessage", args: [String(conv._id), { clientId: "c1" }] } as any);
    const waiting = () => w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.status !== "cancelled").map((m: any) => m.content));
    expect(await waiting()).toEqual([]);
    await send(w, conv._id, "Ship it", "c2");
    expect((await waiting()).map(startLead)).toEqual(["Ship it"]);
    expect((await w.notes(w.p1)).map((n) => n.text)).toEqual(["ten people is the bar"]);
  });

  test("cancelling one of two waiting messages leaves the other with the brief, and the note behind it", async () => {
    for (const cancelled of ["c1", "c2"]) {
      const w = await world();
      const conv = await start(w, "stub-1");
      await send(w, conv._id, "Ship it", "c1");
      await send(w, conv._id, "Keep it small", "c2");
      await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "ten people is the bar", wake: true, source_kind: "listener", call_line: "cl-9:1" });
      await as(w, "ada").mutation(api.dispatch.dispatch, { action: "cancelPendingMessage", args: [String(conv._id), { clientId: cancelled }] } as any);
      const waiting = await w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.status !== "cancelled").map((m: any) => m.content));
      expect(waiting).toHaveLength(2);
      expect(waiting.map(startLead)).toEqual([cancelled === "c1" ? "Keep it small" : "Ship it", null]);
    }
  });

  test("the receipt send briefs it the same way", async () => {
    const w = await world();
    const conv = await start(w, "stub-1");
    const sendV2 = () => as(w, "ada").mutation((api as any).pendingMessages.sendMessageV2, { command_id: "r1", client_id: "r1", conversation_id: conv._id, content: "Go" });
    expect((await sendV2()).status).toBe("acknowledged");
    expect((await sendV2()).status).toBe("acknowledged");
    const rows = await queued(w, conv._id);
    expect(rows).toHaveLength(1);
    expect(startLead(rows[0])).toBe("Go");
  });

  test("notes saved before it started, and the plan an earlier one left, are its to read", async () => {
    const w = await world();
    await w.t.mutation(ps.tellFromServer, { priority_id: w.p1, text: "ten people is the bar", wake: true, source_kind: "listener", call_line: "cl-9:1" });
    await w.t.run(async (ctx: any) => {
      const doc = await ctx.db.insert("docs", { user_id: w.ada, title: "Beta plan", content: "Decided: invite-only.", created_at: NOW, updated_at: NOW } as any);
      const plan = await ctx.db.insert("plans", { user_id: w.ada, workspace: w.ws, team_id: w.acme, short_id: "pl-9", title: "Beta", status: "active", source: "agent", doc_id: doc, created_at: NOW, updated_at: NOW } as any);
      await ctx.db.patch(w.p1, { plan_id: plan });
    });
    const conv = await start(w, "stub-1");
    await send(w, conv._id, "Pick this up", "c1");
    const [first] = await queued(w, conv._id);
    expect(first).toContain("# Your memory: the body of its plan pl-9\n\nDecided: invite-only.");
    const shown = await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" });
    expect(shown.notes_since.map((n: any) => n.text)).toEqual(["ten people is the bar"]);
    expect(await w.t.mutation(pri.cliNotesSeen, { api_token: ADA, short_id: "pri-1", seen_at: Date.now(), conversation_id: "stub-1" })).toMatchObject({ marked: true });
  });

  test("a machine the owner named takes it, even one reserved", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.insert("devices", { user_id: w.ada, device_id: "dev-home", label: "home", platform: "darwin", reserved_for: "home server", last_seen: NOW, created_at: NOW } as any));
    const setHost = (internal as any).prioritySessions.setHost;
    expect(await w.t.mutation(setHost, { userId: w.ada, device: "home" })).toEqual({ device_id: "dev-home", dry_run: true });
    await w.t.mutation(setHost, { userId: w.ada, device: "home", apply: true });
    expect((await start(w, "stub-1")).owner_device_id).toBe("dev-home");
    await expect(w.t.mutation(setHost, { userId: w.ada, device: "nowhere" })).rejects.toThrow(/Unknown device/);
  });
});

describe("never a second one", () => {
  test("with one running or closed, the session is an ordinary private one and the priority keeps its orchestrator", async () => {
    for (const patch of [{}, { inbox_killed_at: NOW }]) {
      const w = await world();
      const seat = await w.seat(w.p1, "jx7pri1", patch);
      const conv = await start(w, "stub-1");
      expect(String((await w.get(w.p1)).session_id)).toBe(String(seat));
      expect([conv.persistent, conv.is_private]).toEqual([undefined, true]);
      // It has no folder either, so the always-on host is told it may start in its home.
      const commands: any[] = ((await w.t.run((ctx: any) => ctx.db.query("daemon_commands").collect())) as any[]).filter((c) => c.command === "start_session");
      expect(commands.map((c) => JSON.parse(c.args).home_ok)).toEqual([true]);
      await send(w, conv._id, "Hello", "c1");
      expect(await queued(w, conv._id)).toEqual(["Hello"]);
    }
  });

  test("one that has ended cannot be written back to life, so its owner's row names none and offers Start, which replaces it", async () => {
    const w = await world();
    const ended = await w.seat(w.p1, "jx7pri1", { ended_at: NOW, status: "completed" });
    const row = async () => (await as(w, "ada").query(api.priorities.list, { workspace: w.ws } as any)).priorities.find((p: any) => p.short_id === "pri-1") as any;
    await send(w, ended, "Are you there?", "c0");
    const [bounced] = await w.t.run((ctx: any) => ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", ended)).collect()) as any[];
    expect(bounced.status).toBe("cancelled");
    expect((await w.get(ended)).ended_at).toBe(NOW);
    expect((await row()).session_id).toBeUndefined();
    expect((await w.t.query(pri.cliShow, { api_token: ADA, short_id: "pri-1" })).priority_session).toBeNull();

    const conv = await start(w, "stub-1");
    expect((await row()).session_id).toBe(String(conv._id));
    await send(w, conv._id, "Pick this up", "c1");
    expect(startLead((await queued(w, conv._id))[0])).toBe("Pick this up");
  });

  test("a killed or closed one stays on its owner's row, and writing in it brings it back", async () => {
    for (const patch of [{ inbox_killed_at: NOW }, { inbox_dismissed_at: NOW, inbox_closed_at: NOW }]) {
      const w = await world();
      const seat = await w.seat(w.p1, "jx7pri1", patch);
      const row = async () => (await as(w, "ada").query(api.priorities.list, { workspace: w.ws } as any)).priorities.find((p: any) => p.short_id === "pri-1") as any;
      expect(await row()).toMatchObject({ session_id: String(seat) });
      expect((await row()).session_run).toBeUndefined();
      await send(w, seat, "Where are we?", "c1");
      expect(await row()).toMatchObject({ session_id: String(seat), session_run: true });
    }
  });

  test("a deleted one may be started again; a teammate, and a done or set-aside priority, may not", async () => {
    const w = await world();
    const old = await w.seat(w.p1, "jx7pri1");
    await w.t.run((ctx: any) => deleteSessionAsOwner(ctx, w.ada, old));
    expect((await start(w, "stub-b", {}, "bea")).persistent).toBeUndefined();
    expect((await w.get(w.p1)).session_id).toBeUndefined();
    for (const status of ["done", "set_aside"]) {
      await w.t.run((ctx: any) => ctx.db.patch(w.p1, { status }));
      await start(w, `stub-${status}`);
      expect((await w.get(w.p1)).session_id).toBeUndefined();
    }
    await w.t.run((ctx: any) => ctx.db.patch(w.p1, { status: "active" }));
    const again = await start(w, "stub-2");
    expect(String((await w.get(w.p1)).session_id)).toBe(String(again._id));
    expect((await w.get(w.p1)).session_deleted_at).toBeUndefined();
  });

  test("a retry of the same create makes nothing more", async () => {
    const w = await world();
    const first = await start(w, "stub-1");
    const before = await w.started();
    expect(String((await start(w, "stub-1"))._id)).toBe(String(first._id));
    expect(await w.started()).toEqual(before);
  });
});
