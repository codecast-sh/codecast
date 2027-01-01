// The cap and the stop are read server against server, and only what a person or codecast sent is a continue (the look itself
// is in agentTasks.parkedOwner.test.ts).

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { HEARTBEAT_ALIVE_MS } from "@codecast/shared/contracts";
import { RUN_WENT_ON_WITHOUT_REPORT } from "./lib/roleRouteUp";
import { T0 } from "./pinWorld.testkit";
import { claim, kinds, parked, resetClock, wentOn, type Row } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const MIN = 60_000;
const opts = { mode: "off", conv: { pending_api_error_at: T0 - 40 * MIN }, task: { max_runtime_ms: 5 * MIN } };
const SKEWS = [["20 minutes ahead", 20 * MIN], ["20 minutes behind", -20 * MIN]] as const;

describe.each(kinds)("%s: the cap and the stop count from the time the row reached the server", (kind) => {
  for (const [clock, skew] of SKEWS) {
    for (const status of ["stopped", "idle", "resuming"] as const) {
      test(`${clock}, continued seconds ago, the agent ${status}: the trigger waits, whatever the row's time says`, async () => {
        const p = await parked(kind, opts);
        await wentOn(p, status, Date.now() + skew, "other", 5000);
        expect(await claim(p.w, p.id)).toBeNull();
        expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 0 });
      });
    }

    test(`${clock}: a run that stopped after the look window is ended without a report`, async () => {
      const p = await parked(kind, opts);
      await wentOn(p, "stopped", Date.now() + skew, "other", 4 * MIN);
      expect(await claim(p.w, p.id)).toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "completed", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT });
    });

    test(`${clock}: an agent that sits idle past the cap is ended, and one inside it is not`, async () => {
      const inside = await parked(kind, opts);
      await wentOn(inside, "idle", Date.now() + skew, "other", 4 * MIN);
      expect(await claim(inside.w, inside.id)).toBeNull();
      expect((await inside.w.row(inside.id)).status).toBe("scheduled");
      const idle = await parked(kind, opts);
      await wentOn(idle, "idle", Date.now() + skew, "other", 6 * MIN);
      expect(await claim(idle.w, idle.id)).toBeNull();
      expect((await idle.w.row(idle.id)).status).toBe("completed");
    });
  }
});

describe.each(kinds)("%s: what the agent writes by itself is its own run's, and what a person or recovery sends is a continue", (kind) => {
  const mine: Row[] = ["own", "tool", "interrupt", "compaction", "reminder", "command", "commandName", "toolText", "notification"];
  const sent: Row[] = ["other", "typed"];
  for (const by of mine) {
    test(`${by}: after the trigger's own frame it is no other driver: the trigger takes the run`, async () => {
      const p = await parked(kind, opts);
      await wentOn(p, "stopped", Date.now() - 6 * MIN, by, 6 * MIN);
      expect(await claim(p.w, p.id)).not.toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "running", run_count: 0 });
    });
  }
  for (const by of sent) {
    test(`${by}: it is a continue, and the run that stopped after it is ended without a report`, async () => {
      const p = await parked(kind, opts);
      await wentOn(p, "stopped", Date.now() - 6 * MIN, by, 6 * MIN);
      expect(await claim(p.w, p.id)).toBeNull();
      expect(await p.w.row(p.id)).toMatchObject({ status: "completed", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT });
    });
  }

  test("a person's message after rows the agent wrote is still a continue, and rows the agent wrote after it do not hide it", async () => {
    const p = await parked(kind, opts);
    await wentOn(p, "stopped", Date.now() - 9 * MIN, "interrupt", 9 * MIN);
    await wentOn(p, "stopped", Date.now(), "typed", 0);
    await wentOn(p, "stopped", Date.now(), "notification", 6 * MIN);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("completed");
  });
});

describe.each(kinds)("%s: a continue is found behind any number of tool results", (kind) => {
  test("300 tool results after a person's message do not hide it", async () => {
    const p = await parked(kind, opts);
    await wentOn(p, "stopped", Date.now() - 6 * MIN, "typed", 6 * MIN);
    await p.w.t.run(async (ctx: any) => {
      for (let i = 0; i < 300; i++) await ctx.db.insert("messages", { conversation_id: p.conv, role: "user", timestamp: Date.now() + 1000 + i, content: `result ${i}`, tool_results: [{ tool_use_id: `t${i}`, content: "ok" }] });
    });
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("completed");
  });
});

describe.each(kinds)("%s: the newest prompts are read first", (kind) => {
  test("a person's message behind 250 of the trigger's own frames is still found", async () => {
    const p = await parked(kind, opts);
    await p.w.t.run(async (ctx: any) => {
      for (let i = 0; i < 250; i++) await ctx.db.insert("messages", { conversation_id: p.conv, role: "user", timestamp: Date.now() - 20 * MIN + i, nav_prompt: true, content: `<scheduled-task title="n" task-id="${p.id}">\nr\n</scheduled-task>` });
    });
    await wentOn(p, "stopped", Date.now() - 6 * MIN, "typed", 6 * MIN);
    expect(await claim(p.w, p.id)).toBeNull();
    expect((await p.w.row(p.id)).status).toBe("completed");
  });
});

describe.each(kinds)("%s: an agent that waits for a permission", (kind) => {
  test("is waited for past the cap while its machine beats, and the row says it waits for a permission", async () => {
    const p = await parked(kind, opts);
    await wentOn(p, "permission_blocked", Date.now() - 20 * MIN, "other", 20 * MIN);
    expect(await claim(p.w, p.id)).toBeNull();
    const row = await p.w.row(p.id);
    expect(row.status).toBe("scheduled");
    expect(row.last_run_summary).toContain("waits for a permission");
  });

  test("is ended when its machine stopped beating", async () => {
    const p = await parked(kind, opts);
    await wentOn(p, "permission_blocked", Date.now() - 20 * MIN, "other", 20 * MIN);
    await p.w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("managed_sessions").first())._id, { last_heartbeat: Date.now() - 2 * HEARTBEAT_ALIVE_MS }));
    expect(await claim(p.w, p.id)).toBeNull();
    expect(await p.w.row(p.id)).toMatchObject({ status: "completed", last_run_summary: RUN_WENT_ON_WITHOUT_REPORT });
  });
});
