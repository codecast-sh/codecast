// Who stopped a run's session, and when its machine said it was gone (lib/stopRecord.ts): what a run reads before it
// starts another in its place (ct-117025). The kill that ended jx73qv0 expired unrun while its run started a second driver.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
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


const undis = (w: any) => w.t.mutation(api.conversations.cliSetSessionVisibility, { session: String(w.hand), action: "undismiss", api_token: TOKEN } as any);
test("K a person's close survives the run's own later kill", async () => {
  const w = await station(); const at = Date.now();
  await w.asUser.mutation(api.dispatch.dispatch, { action: "closeSession", args: [String(w.hand)], patches: { conversations: { [String(w.hand)]: { inbox_dismissed_at: at, inbox_closed_at: at } } } } as any);
  setSystemTime(new Date(Date.now() + 5000));
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ by: "Ada" });
});
test("K2 a person's kill survives it", async () => {
  const w = await station();
  await w.kill();
  setSystemTime(new Date(Date.now() + 5000));
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped).toMatchObject({ by: "Ada" });
});
test("L no owner device: another machine's no_process is no proof", async () => {
  const w = await station();
  await w.t.run((ctx: any) => ctx.db.patch(w.hand, { owner_device_id: undefined }));
  await w.kill({ run_id: "run-1" });
  await w.report({ device_id: "desk", result: "no_process" });
  expect((await w.read()).stopped.gone_at).toBeNull();
});
test("M killed on mac, session moved to desk, re-killed: desk's answer counts", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" });
  await w.t.run((ctx: any) => ctx.db.patch(w.hand, { owner_device_id: "desk" }));
  await w.report({ device_id: "desk" });
  await w.kill({ run_id: "run-1" });
  await w.report({ device_id: "desk" });
  expect((await w.read()).stopped.gone_at).toBeNumber();
});
test("N restore then kill again: old proof is spent", async () => {
  const w = await station();
  await w.kill({ run_id: "run-1" }); await w.report();
  setSystemTime(new Date(Date.now() + 5000));
  await undis(w);
  expect((await w.read()).stopped).toBeNull();
  await w.kill({ run_id: "run-1" });
  expect((await w.read()).stopped.gone_at).toBeNull();
});
test("O a stop that joins an older queued kill is proven after the retry", async () => {
  const w = await station();
  const user = (await w.row(w.hand)).user_id;
  await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", { user_id: user, command: "kill_session", args: JSON.stringify({ conversation_id: w.hand }), created_at: Date.now() - 5000 }));
  await w.kill({ run_id: "run-1" });
  expect((await w.kills()).length).toBe(1);
  await w.report();
  expect((await w.read()).stopped.gone_at).toBeNull();
  await w.kill({ run_id: "run-1" });
  await w.report();
  expect((await w.read()).stopped.gone_at).toBeNumber();
});
