// Who stopped a run's session, and when its machine said it was gone (lib/seatKill.ts): what a run reads before it
// starts another in its place (ct-117025). The kill that ended jx73qv0 expired unrun while its run started a second driver.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import { recordStop, wakeRearmsSince } from "./lib/seatKill";
import { stopStationHands } from "./workflow_runs";
import { TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

async function station() {
  const w = await world({ machines: [{ id: "mac" }, { id: "desk" }] });
  const runLog = await w.conv("runlog1", { message_count: 3 });
  const hand = await w.conv("driver1", { message_count: 25, is_subagent: true, parent_conversation_id: runLog, owner_device_id: "mac", last_message_role: "assistant" });
  const read = async () => {
    const { sessions } = await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, session_ids: [String(hand)], show_all: true, include_killed: true }) as any;
    return sessions.find((s: any) => String(s.id) === String(hand));
  };
  const kill = (extra: Record<string, unknown> = {}) => w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(hand), action: "kill", api_token: TOKEN, ...extra } as any);
  const kills = () => w.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === "kill_session"));
  const report = async (extra: Record<string, unknown> = {}) => {
    const command = (await kills()).at(-1)!;
    await w.t.mutation(api.users.reportCommandResult, { api_token: TOKEN, command_id: command._id, result: "killed_sdk", device_id: "mac", ...extra } as any);
  };
  return { ...w, runLog, hand, read, kill, kills, report };
}

test("a session nobody stopped says nothing", async () => {
  expect((await (await station()).read()).stopped).toBeNull();
});

// A reviewer switched to another agent and stopped moments later left its status on "idle". Its run waited ten minutes, as
// long as the row's last change lets a running machine speak for a quiet session (chg-313, chg-315, chg-316, 2027-01-02).
test("a stopped session reads live until its machine says it is gone, not ten minutes more", async () => {
  const a = await station();
  const now = Date.now();
  await a.t.run(async (ctx) => {
    const { user_id } = (await ctx.db.get(a.hand))!;
    await ctx.db.patch(user_id, { daemon_last_seen: now });
    await ctx.db.insert("managed_sessions", { session_id: "driver1", user_id, conversation_id: a.hand, device_id: "mac", pid: 1, started_at: now - 600_000, last_heartbeat: now - 180_000, agent_status: "idle", agent_status_updated_at: now - 180_000 } as any);
    await ctx.db.patch(a.hand, { updated_at: now - 60_000, is_subagent: undefined, parent_conversation_id: undefined });
  });
  await a.kill({ run_id: "run-1" });
  expect(await a.read()).toMatchObject({ is_live: true, stopped: { gone_at: null } });
  await a.report();
  expect((await a.read()).stopped.gone_at).toBeGreaterThan(0);
  expect((await a.read()).is_live).toBe(false);
});

test("a person's kill names them, and one made from a session names that session too", async () => {
  const a = await station();
  await a.kill();
  expect((await a.read()).stopped).toMatchObject({ cause: "cli:kill", by: "Ada", run_id: null, gone_at: null, machine_away: false });

  const b = await station();
  await b.conv("jx7c9dk", { session_id: "s-other" });
  await b.kill({ from_session: "s-other" });
  expect((await b.read()).stopped.by).toBe("session jx7c9dk (Ada)");
});

test("a kill from the web and a close are recorded as the person's", async () => {
  const a = await station();
  await a.asUser.mutation(api.conversations.killSession, { conversation_id: a.hand, mark_completed: true });
  expect((await a.read()).stopped).toMatchObject({ cause: "web:killSession", by: "Ada" });

  const b = await station();
  const at = Date.now();
  await b.asUser.mutation(api.dispatch.dispatch, { action: "closeSession", args: [String(b.hand)], patches: { conversations: { [String(b.hand)]: { inbox_dismissed_at: at, inbox_closed_at: at } } } } as any);
  expect((await b.read()).stopped).toMatchObject({ by: "Ada" });
});

test("a lead's kill reaches its station's session as the same person's stop", async () => {
  const w = await station();
  await w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(w.runLog), action: "kill", api_token: TOKEN } as any);
  expect((await w.read()).stopped).toMatchObject({ cause: "cascade<-cli:kill", by: "Ada" });
});

test("a run's own stop is the run's, whether its runner or the server asked", async () => {
  const a = await station();
  await a.kill({ run_id: "run-1" });
  expect((await a.read()).stopped).toMatchObject({ by: null, run_id: "run-1" });

  const b = await station();
  const user = (await b.row(b.hand)).user_id;
  await b.t.run((ctx) => stopStationHands(ctx as any, { _id: "run-2", user_id: user, primary_conversation_id: b.runLog, node_statuses: [{ node_id: "drive", session_id: "driver1" }] }));
  expect((await b.read()).stopped).toMatchObject({ cause: "station_ended", by: null, run_id: "run-2" });
});

test("it is gone once the machine it ran on says so, and no other answer counts", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" });
  for (const no of [{ device_id: "desk", result: "no_process" }, { result: "Handled by watchdog (daemon was dead): restarting" }, { error: "pid 7 survived the kill" }, { error: "expired_ttl", result: undefined }]) {
    await w.report(no);
    expect((await w.read()).stopped.gone_at).toBeNull();
  }
  await w.report();
  expect((await w.read()).stopped.gone_at).toBeNumber();
  // Asked again, it waits for the machine's word again, and stays the stop it was.
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ run_id: "run-1", by: null, gone_at: null });
});

test("a session stopped again keeps when it was first stopped, for the triggers that stop took", () => {
  const first = { at: 10, cause: "priority-closed", session: "jx7c9dk" };
  const again = (record: any, at: number) => recordStop({ stop_record: record, inbox_dismissed_at: record.at }, { at, cause: "cli:kill", by: { run_id: "run-1" } });
  const second = again(first, 20);
  expect(second).toMatchObject({ at: 20, since: 10, session: "jx7c9dk" });
  const third = again(second, 30);
  expect(third).toMatchObject({ at: 30, since: 10 });
  expect(wakeRearmsSince({ stop_record: third, inbox_killed_at: 30 })).toBe(10);
  // Asked again with the same stamp, it is the same stop.
  expect(again(first, 10).since).toBeUndefined();
});

test("a CLI that does not name its machine is known by the claim it took", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" });
  await w.report({ device_id: undefined });
  expect((await w.read()).stopped.gone_at).toBeNull();
  const [command] = await w.kills();
  await w.t.run((ctx) => ctx.db.insert("daemon_command_claims", { user_id: command.user_id, command_id: command._id, device_id: "mac", boot_id: "b", claimed_at: Date.now() }));
  await w.report({ device_id: undefined });
  expect((await w.read()).stopped.gone_at).toBeNumber();
});

test("a stop whose machine is offline says so, and a restored session's stop is spent", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" });
  setSystemTime(new Date(Date.now() + 30 * 60_000));
  expect((await w.read()).stopped.machine_away).toBe(true);
  await w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(w.hand), action: "undismiss", api_token: TOKEN } as any);
  expect((await w.read()).stopped).toBeNull();
});

test("a kill from before stops were recorded names nobody, even once a run asks for it again", async () => {
  const w = await station();
  await w.t.run((ctx) => ctx.db.patch(w.hand, { inbox_killed_at: 5, inbox_dismissed_at: 5, status: "completed" }));
  expect((await w.read()).stopped).toMatchObject({ at: 5, cause: "unknown", by: null, run_id: null });
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ at: 5, cause: "unknown", run_id: null });
});

const undis = (w: any) => w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(w.hand), action: "undismiss", api_token: TOKEN } as any);
test("a person's close stands over the run's own later kill", async () => {
  const w = await station(); const at = Date.now();
  await w.asUser.mutation(api.dispatch.dispatch, { action: "closeSession", args: [String(w.hand)], patches: { conversations: { [String(w.hand)]: { inbox_dismissed_at: at, inbox_closed_at: at } } } } as any);
  setSystemTime(new Date(Date.now() + 5000));
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ by: "Ada" });
});

test("a person's kill stands over the run's, whichever came first", async () => {
  const w = await station();
  await w.kill();
  setSystemTime(new Date(Date.now() + 5000));
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ by: "Ada" });
  const other = await station();
  await other.kill({ run_id: "run-1" });
  await other.kill();
  expect((await other.read()).stopped).toMatchObject({ by: "Ada", run_id: null });
});

test("with no machine on record, one that merely finds no process proves nothing", async () => {
  const w = await station();
  await w.t.run((ctx: any) => ctx.db.patch(w.hand, { owner_device_id: undefined }));
  await w.kill({ run_id: "run-1" });
  await w.report({ device_id: "desk", result: "no_process" });
  expect((await w.read()).stopped.gone_at).toBeNull();
});

test("a session that moved machines is shown gone by the one it is on", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" });
  await w.t.run((ctx: any) => ctx.db.patch(w.hand, { owner_device_id: "desk" }));
  await w.report({ device_id: "desk" });
  await w.kill({ run_id: "run-1" });
  await w.report({ device_id: "desk" });
  expect((await w.read()).stopped.gone_at).toBeNumber();
});

test("a restored session's old proof is spent", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" }); await w.report();
  setSystemTime(new Date(Date.now() + 5000));
  await undis(w);
  expect((await w.read()).stopped).toBeNull();
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped.gone_at).toBeNull();
});

test("a stop is proven by its own kill, never by an older one still queued", async () => {
  const w = await station();
  const user = (await w.row(w.hand)).user_id;
  const older = await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: user, command: "kill_session", args: JSON.stringify({ conversation_id: w.hand }), created_at: Date.now() - 5000 }));
  await w.kill({ run_id: "run-1" });
  expect((await w.kills()).length).toBe(2);
  await w.report({ command_id: older });
  expect((await w.read()).stopped.gone_at).toBeNull();
  await w.report();
  expect((await w.read()).stopped.gone_at).toBeNumber();
});

test("clearing away a session its run already ended is not a stop of a driver", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" }); await w.report();
  expect((await w.read()).stopped.gone_at).toBeNumber();
  setSystemTime(new Date(Date.now() + 60_000));
  await w.kill();
  expect((await w.read()).stopped).toMatchObject({ run_id: "run-1", by: null });
});
