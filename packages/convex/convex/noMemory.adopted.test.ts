import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, api, finishBackends } from "./originator.testkit";
import { drain, teamWorld } from "./noMemory.world.testkit";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL } from "./lib/noMemory";

afterEach(finishBackends);

// A parent link made by adopting (a person drags one session under another, or a call to
// /cli/sessions/owners/apply with adopt_parent) is not a start: the session was not started
// there, so the link opens nothing in either direction.

const onTeam = teamWorld;
const adopt = (w: Awaited<ReturnType<typeof world>>, session: string, parent: string, as?: string) =>
  w.call("/cli/sessions/owners/apply", { session_id: session, adopt_parent: parent }, as);

describe("adopting a session under another opens no read", () => {
  test("an ordinary agent that adopts a session without memory under itself is still refused it", async () => {
    const w = await onTeam();
    const adopted = await adopt(w, "sess-quiet", "sess-other", "sess-other");
    expect(adopted.status).toBe(200);
    expect(adopted.body?.error).toBeUndefined();
    const row = (await w.t.run((ctx: any) => ctx.db.get(w.quiet))) as any;
    expect(String(row.parent_conversation_id)).toBe(String(w.other));
    expect(row.adopted_at).toBeGreaterThan(0);
    const read = await w.call("/cli/read", { conversation_id: "sess-quiet" }, "sess-other");
    expect(read.status).toBe(403);
    expect(read.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("a session without memory that adopts an ordinary session under itself still cannot read it", async () => {
    const w = await onTeam();
    const adopted = await adopt(w, "sess-other", "sess-quiet", "sess-quiet");
    expect(adopted.status).toBe(200);
    expect(adopted.body?.error).toBeUndefined();
    const read = await w.call("/cli/read", { conversation_id: "sess-other" }, "sess-quiet");
    expect(read.status).toBe(403);
    expect(read.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });

  test("a person who drags a session without memory under an agent does not open it for that agent", async () => {
    const w = await onTeam();
    expect((await adopt(w, "sess-quiet", "sess-other")).status).toBe(200);
    const read = await w.call("/cli/read", { conversation_id: "sess-quiet" }, "sess-other");
    expect(read.status).toBe(403);
    expect(read.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("a person who drags an ordinary session under one without memory does not open it for that one", async () => {
    const w = await onTeam();
    expect((await adopt(w, "sess-other", "sess-quiet")).status).toBe(200);
    const read = await w.call("/cli/read", { conversation_id: "sess-other" }, "sess-quiet");
    expect(read.status).toBe(403);
    expect(read.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });

  test("an ordinary session a person drags under one without memory keeps its own reads", async () => {
    const w = await onTeam();
    await w.conv({ title: "Started by other", session_id: "sess-mine", spawned_by_conversation_id: w.other });
    expect((await adopt(w, "sess-other", "sess-quiet")).status).toBe(200);
    for (const session of ["sess-other", "sess-mine"]) expect((await w.call("/cli/read", { conversation_id: session }, "sess-other")).status, session).toBe(200);
    expect((await w.call("/cli/search", { query: "anything" }, "sess-other")).status).toBe(200);
    // The one it was dragged under stays closed to it.
    expect((await w.call("/cli/read", { conversation_id: "sess-quiet" }, "sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("a session still reads what it started after a person drags that away", async () => {
    const w = await onTeam();
    const mine = await w.conv({ title: "Started quiet", session_id: "sess-mine", spawned_by_conversation_id: w.quiet, no_memory: true });
    await w.t.run(async (ctx: any) => ctx.db.patch(mine, { team_id: (await ctx.db.get(w.quiet)).team_id }));
    expect((await adopt(w, "sess-mine", "sess-other")).status).toBe(200);
    expect((await w.call("/cli/read", { conversation_id: "sess-mine" }, "sess-quiet")).status).toBe(200);
    expect((await w.call("/cli/read", { conversation_id: "sess-mine" }, "sess-other")).body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
  });

  test("what was started under an adopted session is not a start of its new parent, but the parent's own children still are", async () => {
    const w = await onTeam();
    await w.conv({ title: "Started here", session_id: "sess-child", parent_conversation_id: w.quiet, no_memory: true });
    const drag = await w.conv({ title: "Dragged", session_id: "sess-drag" });
    await w.conv({ title: "Under dragged", session_id: "sess-below", parent_conversation_id: drag });
    await w.t.run(async (ctx: any) => ctx.db.patch(drag, { team_id: (await ctx.db.get(w.quiet)).team_id }));
    expect((await adopt(w, "sess-drag", "sess-child")).status).toBe(200);
    const read = (session: string) => w.call("/cli/read", { conversation_id: session }, "sess-quiet");
    expect((await read("sess-child")).status).toBe(200);
    for (const session of ["sess-drag", "sess-below"]) {
      const res = await read(session);
      expect(res.status, session).toBe(403);
      expect(res.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
  });
});

describe("the flag handed down by a link skips what was dragged there", () => {
  test("a session dragged under a session, and everything below it, keeps its history when that session is linked under one without memory", async () => {
    const w = await onTeam();
    const mid = await w.conv({ title: "Linked later", session_id: "sess-mid" });
    const started = await w.conv({ title: "Started under mid", session_id: "sess-started", parent_conversation_id: mid });
    const dragged = await w.conv({ title: "Dragged under mid", session_id: "sess-dragged" });
    const below = await w.conv({ title: "Below the dragged", session_id: "sess-below", parent_conversation_id: dragged });
    await w.t.run(async (ctx: any) => {
      const team = (await ctx.db.get(w.quiet)).team_id;
      for (const id of [mid, dragged]) await ctx.db.patch(id, { team_id: team });
    });
    // A person drags it there first, then mid is linked under a session without memory.
    expect((await adopt(w, "sess-dragged", "sess-mid")).status).toBe(200);
    await w.t.mutation(api.conversations.setParentConversation, { conversation_id: mid, parent_conversation_id: w.quiet, api_token: ANA_TOKEN });
    await drain(w);
    expect(await w.flag(mid)).toBe(true);
    expect(await w.flag(started)).toBe(true);
    expect(await w.flag(dragged)).toBe(false);
    expect(await w.flag(below)).toBe(false);
  });
});
