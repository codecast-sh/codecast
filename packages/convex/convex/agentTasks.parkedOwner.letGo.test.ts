// A run the trigger let go (let_go_runs): its late report never ends a newer firing, and a switch made before it was replaced
// never brings it back beside the new one.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { RESUME_TEXT } from "./pendingMessageWrites";
import { enqueuePendingMessage } from "./pendingMessages";
import { H, TOKEN } from "./pinWorld.testkit";
import { THREAD, claim, kinds, limited, parked, report, resetClock, wentOn } from "./agentTasks.parkedOwner.testkit";

setDefaultTimeout(60_000);
afterEach(resetClock);

const NEXT = "019e0000-aaaa-bbbb-cccc-000000000002";
const recurring = { schedule_type: "recurring", interval_ms: H };
/** The firing under way starts run NEXT, and that one meets a limit as well. */
const nextParks = async (p: any, kind: string) => {
  await p.w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: p.w.ids.user, agent_type: kind === "codex" ? "codex" : "claude_code", session_id: NEXT, status: "active", started_at: Date.now(), message_count: 1, project_path: "/r", ...limited, updated_at: Date.now() }));
  await p.w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", error: "limit", run_session_uuid: NEXT });
};
const pressed = async (kind: any, task: Record<string, unknown> = {}) => {
  const p = await parked(kind, { mode: "off", task });
  await wentOn(p, "working");
  expect(await p.w.as.mutation(api.agentTasks.webRunNow, { task_id: p.id } as any)).toBeTruthy();
  return p;
};
const switchMade = (p: any, agoMs: number) => p.w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: p.w.ids.user, command: "switch_account", args: JSON.stringify({ conversation_ids: [String(p.conv)], continue_blocked: true }), created_at: Date.now() - agoMs, executed_at: Date.now() - agoMs }));
const lateContinue = (p: any, command: any) => p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: RESUME_TEXT, client_id: `acct-switch-${command}-${p.conv}`, api_token: TOKEN });
/** The owner moves the trigger off the parked run: another account for a Claude run, another agent for a Codex one. */
const movePin = (p: any, kind: string) => p.w.as.mutation(api.agentTasks.webUpdate, { task_id: p.id, ...(kind === "codex" ? { agent_type: "claude" } : { cc_account: "fleet" }) } as any);

describe.each(kinds)("%s: the report of a run that went on without the trigger", (kind) => {
  test.each([["one-off", {}], ["repeating", recurring]] as const)("%s: does not erase the park of the run that Run now started", async (_name, task) => {
    const p = await pressed(kind, task);
    expect(await claim(p.w, p.id)).not.toBeNull();
    await nextParks(p, kind);
    const before = await p.w.row(p.id);
    expect(before).toMatchObject({ status: "scheduled", parked_run_session_uuid: NEXT, run_count: 1 });
    expect(await report(p.w, p.id, "the old run's")).toBe(false);
    expect(await p.w.row(p.id)).toEqual(before);
  });

  test("repeating: does not overwrite the summary of the newer run that ended, nor count again", async () => {
    const p = await pressed(kind, recurring);
    await claim(p.w, p.id);
    await p.w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: p.id, daemon_id: "d1", summary: "the new run's", run_session_uuid: NEXT });
    const before = await p.w.row(p.id);
    expect(before).toMatchObject({ status: "scheduled", run_count: 2, last_run_summary: "the new run's" });
    expect(await report(p.w, p.id, "the old run's")).toBe(false);
    expect(await p.w.row(p.id)).toEqual(before);
  });

  test("before the new firing starts it records once, counts nothing and leaves the press armed", async () => {
    const p = await pressed(kind, recurring);
    const { run_at } = await p.w.row(p.id);
    expect(await report(p.w, p.id, "the old run's")).toBe(true);
    expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", run_count: 1, run_at, last_run_summary: "the old run's" });
    expect(await report(p.w, p.id, "twice")).toBe(false);
    expect(await p.w.row(p.id)).toMatchObject({ run_count: 1, last_run_summary: "the old run's" });
  });
});

describe.each(kinds)("%s: a run an edit replaced", (kind) => {
  test("is not continued by a switch made before the edit: not before, during or after the new firing", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    const command = await switchMade(p, 11 * 60_000);
    await movePin(p, kind);
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBeUndefined();
    expect(await lateContinue(p, command)).toBeNull();
    await p.w.t.run((ctx: any) => ctx.db.patch(p.id, { run_at: Date.now() - 1 }));
    expect(await claim(p.w, p.id)).toMatchObject({ _id: p.id });
    expect(await lateContinue(p, command)).toBeNull();
    await nextParks(p, kind);
    expect(await lateContinue(p, command)).toBeNull();
    expect(await report(p.w, p.id, "the old run's")).toBe(false); // nor does its report end the new one's park
    expect((await p.w.row(p.id)).parked_run_session_uuid).toBe(NEXT);
  });

  test("still takes a switch a person makes after the edit, and what they type", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    await movePin(p, kind);
    expect(await lateContinue(p, await switchMade(p, -1000))).not.toBeNull();
    expect(await p.w.t.mutation(api.pendingMessages.sendMessageToSession, { conversation_id: p.conv, content: "go on", client_id: "web-1", api_token: TOKEN })).not.toBeNull();
  });

  test("loses the continue of codecast's own that waits for its machine, and a person's stays", async () => {
    const p = await parked(kind, { mode: "off", task: recurring });
    const [own, typed] = await p.w.t.run(async (ctx: any) => {
      const conv = await ctx.db.get(p.conv);
      return [await enqueuePendingMessage(ctx, conv, p.w.ids.user, { content: RESUME_TEXT, client_id: `continue-blocked-${p.conv}` }), await enqueuePendingMessage(ctx, conv, p.w.ids.user, { content: RESUME_TEXT, client_id: "web-2" })];
    });
    await movePin(p, kind);
    expect((await p.w.row(own)).status).toBe("cancelled");
    expect((await p.w.row(typed)).status).toBe("pending");
  });
});

test("codex: a run the claim replaced is not continued by an older switch once the new one is parked", async () => {
  const p = await parked("codex", { mode: "off" });
  const command = await switchMade(p, 11 * 60_000);
  expect(await claim(p.w, p.id)).not.toBeNull();
  await nextParks(p, "codex");
  expect((await p.w.row(p.id)).let_go_runs).toMatchObject([{ uuid: THREAD, replaced: true }]);
  expect(await lateContinue(p, command)).toBeNull();
  expect(await report(p.w, p.id, "the old run's")).toBe(false);
  expect(await p.w.row(p.id)).toMatchObject({ status: "scheduled", parked_run_session_uuid: NEXT });
});
