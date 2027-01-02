// Fixtures of the parked-run suites: a trigger whose run hit a usage limit and was parked, one whose run still goes, and
// the ways somebody else continues the run (recovery, a person).
import { setSystemTime } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { H, T0, TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";
import { navPromptField } from "./userMessagesFilter";

export const THREAD = "019e0000-aaaa-bbbb-cccc-000000000001";
export const modes: Record<string, Record<string, unknown>> = { auto: { cc_auto_switch: true }, ask: { cc_recovery_ask: true }, resume: { cc_auto_continue: true }, off: {} };
export const win = (percent: number, resetsIn: number) => ({ percent, resets_at: T0 + resetsIn });
// A Codex login with room again: its window rolled after the park, so recovery continues.
export const codexLogin = {
  active_email: "a@x.com", active_since: T0 - 24 * H,
  profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0 - 1000, session: { percent: 4, resets_at: T0 - 5 * 60_000 }, weekly: win(30, 72 * H) } }],
};
// ... and one that is spent for hours: recovery finds no account with room.
export const codexSpent = { ...codexLogin, profiles: [{ name: "a", email: "a@x.com", usage: { fetched_at: T0 - 1000, session: win(100, 5 * H), weekly: win(30, 72 * H) } }] };
export const limited = { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 10 * 60_000, updated_at: T0 - 9 * 60_000 };
export const claim = (w: any, id: any, says: Record<string, unknown> = {}) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_pins: true, profile_pins: true, codex_profile_runs: true, ...says });
export const recover = (w: any) => w.t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: w.ids.user });
export const sends = (w: any) => w.t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => m.content === "continue"));
export const waiting = async (w: any) => (await sends(w)).filter((m: any) => m.status === "pending" || m.status === "injected");
export const report = (w: any, id: any, summary = "all done") => w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, run_session_uuid: THREAD, summary });
export const due = (w: any) => w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN });

export type Kind = "codex" | "claude";
export type Parked = Awaited<ReturnType<typeof parked>>;
/** A trigger whose run hit the limit and was parked, with its conversation stamped as the run. */
export async function parked(kind: Kind, o: { mode?: string; conv?: Record<string, unknown>; task?: Record<string, unknown>; profiles?: any[]; device?: Record<string, unknown> } = {}) {
  const w = await pinWorld([{ session_id: THREAD, agent_type: kind === "codex" ? "codex" : "claude_code", ...limited, ...o.conv }], {
    mode: modes[o.mode ?? "auto"], profiles: o.profiles, device: o.device ?? (kind === "codex" ? { codex_accounts: codexLogin, settings: { codex_reset_credit_auto: false } } : {}),
  });
  const owner = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.user, agent_type: "claude_code", session_id: "owner", status: "active", started_at: T0 - H, updated_at: T0, message_count: 1, project_path: "/r" }));
  const id: Id<"agent_tasks"> = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
    agent_type: kind, status: "running", lease_holder: "d1", lease_expires_at: T0 + 300_000, firing_claimed_at: T0 - 5000, firing_generation: 1,
    created_by_conversation_id: owner, wake_creator: true, ...o.task,
  })));
  await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "Exceeded max runtime", run_session_uuid: THREAD });
  return { w, id, conv: w.ids.convs[0], owner };
}
/** A trigger whose first run is still going (its pane sits at the banner): not parked yet. */
export async function running(kind: Kind, o: { mode?: string; task?: Record<string, unknown> } = {}) {
  const w = await pinWorld([{ session_id: THREAD, agent_type: kind === "codex" ? "codex" : "claude_code", ...limited }], {
    mode: modes[o.mode ?? "auto"], device: kind === "codex" ? { codex_accounts: codexLogin, settings: { codex_reset_credit_auto: false } } : {},
  });
  const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
    agent_type: kind, status: "running", lease_holder: "d1", lease_expires_at: T0 + 300_000, firing_claimed_at: T0 - 5000, firing_generation: 1, ...o.task,
  })));
  await w.t.run((ctx: any) => ctx.db.patch(w.ids.convs[0], { agent_task_id: id }));
  return { w, id, conv: w.ids.convs[0] };
}
/** Somebody continued the run (recovery, or a person): its continue landed, the banner is gone, and the agent works or has stopped.
 *  `at` is the machine's time on the message, `arrivedAgoMs` how long ago it reached the server (by default as long ago as `at`
 *  says, which a machine with the right clock would show). `by` says whose message it is: another's ("continue"), the trigger's
 *  own frame, a tool result, or one of the rows the agent writes by itself. The agent's status is stamped when the message
 *  arrived. */
export type Row = "other" | "own" | "tool" | "interrupt" | "compaction" | "reminder" | "command" | "notification" | "typed" | "toolText" | "commandName" | "ownPlain" | "anotherPlain" | "anotherTask" | "sessionMessage" | "goal";
const plainFrame = (id: unknown) => `[Codecast Task: Sweep]\nTask ID: ${id}\nMode: apply\n\nLook at the queue.\n\n---\nInstructions:\n- When done, run: cast trigger complete tr-1 --summary -`;
const ROWS: Record<Row, (id: unknown) => string> = {
  other: () => "continue", typed: () => "what did you find so far? don't do anything yet",
  own: (id) => `<scheduled-task title="n" task-id="${id}">\nr\n</scheduled-task>`, tool: () => "",
  interrupt: () => "[Request interrupted by user]", compaction: () => "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.",
  reminder: () => "<system-reminder>\nThe task tools haven't been used recently.\n</system-reminder>", command: () => "<local-command-stdout>Set model to opus</local-command-stdout>",
  toolText: () => "the file has three lines and none of them is empty", commandName: () => "<command-name>/model</command-name>\n<command-message>model</command-message>",
  // The frame the daemon gives a run it spawns or a Codex thread it resumes (cli buildTriggerFrame, pinned against isTriggerFrameOf by
  // cli/src/triggerFrame.test.ts), and another task's, and what another driver sends a run.
  ownPlain: (id) => plainFrame(id), anotherPlain: () => plainFrame("another-task"),
  anotherTask: () => `<scheduled-task title="n" task-id="another-task">\nr\n</scheduled-task>`,
  sessionMessage: () => `<session-message from="cc-1" from_id="abc">please pick this up</session-message>`, goal: () => "<codecast-goal>\nnext step\n</codecast-goal>",
  notification: () => "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
};
export async function wentOn(p: Pick<Parked, "w" | "conv"> & { id?: Id<"agent_tasks"> }, status: "working" | "stopped" | "idle" | "permission_blocked" | "resuming" = "working", at = Date.now(), by: Row = "other", arrivedAgoMs = Math.max(0, Date.now() - at)) {
  const arrived = Date.now();
  await p.w.t.run(async (ctx: any) => {
    await ctx.db.patch(p.conv, { pending_api_error: false, pending_api_error_kind: undefined, pending_api_error_at: undefined, last_user_message_at: at, updated_at: at });
    const msg = {
      conversation_id: p.conv, role: "user" as const, timestamp: at, content: ROWS[by](p.id),
      ...(by === "tool" || by === "toolText" ? { tool_results: [{ tool_use_id: "t1", content: "ok" }] } : {}),
    };
    await ctx.db.insert("messages", { ...msg, ...navPromptField(msg) });
    for (const m of await ctx.db.query("pending_messages").collect()) if (m.content === "continue" && m.status !== "delivered") await ctx.db.patch(m._id, { status: "delivered" });
    const beat = arrived + arrivedAgoMs; // its machine beats at the time the test looks, whenever the message came
    const row = await ctx.db.query("managed_sessions").withIndex("by_session_id", (q: any) => q.eq("session_id", THREAD)).first();
    if (row) await ctx.db.patch(row._id, { agent_status: status, agent_status_updated_at: Date.now() + 2, last_heartbeat: beat });
    else await ctx.db.insert("managed_sessions", { session_id: THREAD, conversation_id: p.conv, user_id: p.w.ids.user, pid: 1, started_at: at, last_heartbeat: beat, agent_status: status, agent_status_updated_at: Date.now() + 2 });
  });
  // The message reached the server `arrivedAgoMs` ago: the clock moves on (each test file puts it back, afterEach(resetClock)).
  if (arrivedAgoMs > 0) setSystemTime(new Date(arrived + arrivedAgoMs));
}
export const resetClock = () => setSystemTime();
/** The run met a limit again after it went on. */
export const limitAgain = (p: Pick<Parked, "w" | "conv">, at = Date.now() + 1000) => p.w.t.run((ctx: any) => ctx.db.patch(p.conv, { ...limited, pending_api_error_at: at, updated_at: Date.now() + 1000 }));
export const commandsOf = (w: any) => w.t.run((ctx: any) => ctx.db.query("daemon_commands").collect());
export const patchCommands = (w: any, patch: (c: any) => Record<string, unknown>) => w.t.run(async (ctx: any) => { for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, patch(c)); });
export const person = (w: any, conv: any) => w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [conv] });

export const kinds = ["codex", "claude"] as const;
