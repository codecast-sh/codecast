import { afterEach, describe, expect, test } from "bun:test";
import { api, ANA_TOKEN, finishBackends } from "./originator.testkit";
import { drain, world } from "./noMemory.world.testkit";
import { NO_MEMORY_TARGET_REFUSAL } from "./lib/noMemory";
import { makeSessionStartsDb } from "./lib/sessionStarts";

afterEach(finishBackends);

// A child started before its parent was linked: the link gives the child the flag, and what the child started
// earlier is below a session without memory too. The gate counts any session above a target, and the link hands
// the flag down to the rows the listings read.

const link = (w: Awaited<ReturnType<typeof world>>, child: unknown, parent: unknown) =>
  w.t.mutation(api.conversations.setParentConversation, { conversation_id: child, parent_conversation_id: parent, api_token: ANA_TOKEN });

describe("the gate counts a session above the target", () => {
  test("an agent is refused a session whose parent was linked under a session without memory, though neither has the flag", async () => {
    const w = await world();
    const mid = await w.conv({ title: "Linked later", session_id: "sess-mid" });
    await w.conv({ title: "Started earlier", session_id: "sess-below", parent_conversation_id: mid });
    // The link as an older writer made it: the parent, no flag.
    await w.t.run((ctx: any) => ctx.db.patch(mid, { parent_conversation_id: w.quiet }));
    expect(await w.flag(mid)).toBe(false);
    const read = await w.call("/cli/read", { conversation_id: "sess-below" }, "sess-other");
    expect(read.status).toBe(403);
    expect(read.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    // The person's own call, which names no session, reads it.
    expect((await w.call("/cli/read", { conversation_id: "sess-below" })).status).toBe(200);
  });

  test("the session that started it keeps reading it, and a session in its tree does too", async () => {
    const w = await world();
    const starter = await w.conv({ title: "Starter", session_id: "sess-starter" });
    await w.conv({ title: "Started", session_id: "sess-started", parent_conversation_id: starter, no_memory: true });
    expect((await w.call("/cli/read", { conversation_id: "sess-started" }, "sess-starter")).status).toBe(200);
    expect((await w.call("/cli/read", { conversation_id: "sess-started" }, "sess-other")).status).toBe(403);
    // A child under the session without memory reads its sibling, which has the flag only through the tree.
    const kid = await w.conv({ title: "Quiet kid", session_id: "sess-kid", parent_conversation_id: w.quiet });
    await w.conv({ title: "Quiet sibling", session_id: "sess-sib", parent_conversation_id: kid });
    expect((await w.call("/cli/read", { conversation_id: "sess-sib" }, "sess-quiet")).status).toBe(200);
    expect((await w.call("/cli/read", { conversation_id: "sess-sib" }, "sess-kid")).status).toBe(200);
  });
});

describe("a link that gives a session the flag hands it down", () => {
  test("to its children and grandchildren, and a link under a session with memory changes nothing", async () => {
    const w = await world();
    const mid = await w.conv({ title: "Linked later", session_id: "sess-mid" });
    const child = await w.conv({ title: "Child", session_id: "sess-child", parent_conversation_id: mid });
    const grand = await w.conv({ title: "Grandchild", session_id: "sess-grand", parent_conversation_id: child });
    const spawned = await w.conv({ title: "Spawned", session_id: "sess-spawned", spawned_by_conversation_id: mid });
    const forked = await w.conv({ title: "Forked", session_id: "sess-forked", forked_from: child });
    const plainMid = await w.conv({ title: "Plain mid", session_id: "sess-plainmid" });
    const plainChild = await w.conv({ title: "Plain child", session_id: "sess-plainchild", parent_conversation_id: plainMid });
    await link(w, plainMid, w.other);
    expect(await w.flag(plainChild)).toBe(false);
    await link(w, mid, w.quiet);
    await drain(w);
    for (const [name, id] of [["mid", mid], ["child", child], ["grandchild", grand], ["spawned", spawned], ["forked", forked]] as const) expect(await w.flag(id), name).toBe(true);
  });

  test("a second run changes nothing, and a row that has the flag is not walked again", async () => {
    const w = await world();
    const mid = await w.conv({ title: "Linked later", session_id: "sess-mid" });
    const child = await w.conv({ title: "Child", session_id: "sess-child", parent_conversation_id: mid });
    await link(w, mid, w.quiet);
    await link(w, mid, w.quiet);
    await drain(w);
    expect(await w.flag(child)).toBe(true);
    // A session set free of a flag it never had stays free: only turning on is ever written.
    const free = await w.conv({ title: "Free", session_id: "sess-free", parent_conversation_id: w.other });
    await link(w, free, w.other);
    expect(await w.flag(free)).toBe(false);
  });

  test("more children than one mutation walks are all reached by the scheduled follow-up", async () => {
    const w = await world();
    const mid = await w.conv({ title: "Linked later", session_id: "sess-mid" });
    const kids: unknown[] = [];
    for (let i = 0; i < 40; i++) kids.push(await w.conv({ title: `Kid ${i}`, session_id: `sess-kid-${i}`, parent_conversation_id: mid }));
    const deep = await w.conv({ title: "Deep", session_id: "sess-deep", parent_conversation_id: kids[39] });
    await link(w, mid, w.quiet);
    // Not all of them in the one mutation.
    const first = await Promise.all(kids.map((k) => w.flag(k)));
    expect(first.filter(Boolean).length).toBeLessThan(40);
    await drain(w);
    expect((await Promise.all([...kids, deep].map((k) => w.flag(k)))).every(Boolean)).toBe(true);
  });

  test("two sessions linked at once each hand it down", async () => {
    const w = await world();
    const mids = [await w.conv({ title: "One", session_id: "sess-one" }), await w.conv({ title: "Two", session_id: "sess-two" })];
    const kids: unknown[] = [];
    for (const [i, mid] of mids.entries()) {
      const kid = await w.conv({ title: `Kid ${i}`, session_id: `sess-k${i}`, parent_conversation_id: mid });
      kids.push(kid, await w.conv({ title: `Below ${i}`, session_id: `sess-b${i}`, parent_conversation_id: kid }));
    }
    await w.t.run(async (ctx: any) => {
      const db = makeSessionStartsDb(ctx.db, ctx.db, ctx.scheduler);
      await Promise.all(mids.map((id) => db.patch(id, { parent_conversation_id: w.quiet, no_memory: true })));
    });
    await drain(w);
    expect(await Promise.all(kids.map((k) => w.flag(k)))).toEqual([true, true, true, true]);
  });

  test("sessions that name each other end the walk", async () => {
    const w = await world();
    const a = await w.conv({ title: "A", session_id: "sess-a" });
    const b = await w.conv({ title: "B", session_id: "sess-b", parent_conversation_id: a });
    await w.t.run((ctx: any) => ctx.db.patch(a, { spawned_by_conversation_id: b }));
    await link(w, a, w.quiet);
    expect([await w.flag(a), await w.flag(b)]).toEqual([true, true]);
    // Nothing is left for a follow-up: a row that has the flag is not walked again.
    const left = await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
    expect(left.filter((f: any) => String(f.name).includes("handDownNoMemoryPage"))).toEqual([]);
  });
});

describe("the gate climbs a deep tree", () => {
  test("a session twenty links below one without memory is closed to another agent and open to the one that started it", async () => {
    const w = await world();
    let above: unknown = w.quiet;
    const below: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      above = await w.conv({ title: `Deep ${i}`, session_id: `sess-deep-${i}`, parent_conversation_id: above });
      below.push(above);
    }
    expect((await w.call("/cli/read", { conversation_id: "sess-deep-19" }, "sess-other")).status).toBe(403);
    expect((await w.call("/cli/read", { conversation_id: "sess-deep-19" }, "sess-quiet")).status).toBe(200);
    expect((await w.call("/cli/read", { conversation_id: "sess-deep-19" }, "sess-deep-0")).status).toBe(200);
    // A session that has no flag of its own, twenty links down, is quiet for what it reads.
    expect((await w.call("/cli/read", { conversation_id: "sess-other" }, "sess-deep-19")).status).toBe(403);
  });
});
