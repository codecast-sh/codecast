// A small world for the shepherd's tests: pull requests of one session with their triggers, a daemon that claims and
// finishes them, and three pull requests heard at once (the lead's trigger holds the message). Shared by the tests that follow a story.
import { setSystemTime } from "bun:test";
import { armedTriggerRows, makeFakeDb } from "./testDb";
import { recordingScheduler, settleWakes, type Scheduled } from "./prWake.testkit";
import { wakeShepherd } from "./prShepherd";

export const CONV = "conv_1" as any;
export const T0 = Date.UTC(2026, 8, 3, 10, 0, 0);
export const MIN = 60_000;

const task = (n: number, over: Record<string, any> = {}) => ({
  _id: `task_${n}`, user_id: "user_1", title: `Shepherd PR #${n}`, prompt: `old ${n}`, status: "scheduled", schedule_type: "event",
  originating_conversation_id: CONV, retry_count: 0, run_count: 0, created_at: 0, mode: "apply",
  event_filter: { event_type: "pr_shepherd", repository: "codecast-sh/codecast", pr_number: n }, ...over,
});
const pull = (n: number, over: Record<string, any> = {}) => ({
  _id: `pr_${n}`, team_id: "team_1", repository: "codecast-sh/codecast", number: n, title: `Change ${n}`, state: "open", head_ref: `b${n}`, base_ref: "main",
  head_sha: "abcdef1234567890", author_github_username: "ashot", linked_session_ids: [], created_at: n, updated_at: 100 + n,
  shepherd_conversation_id: CONV, shepherd_enabled: true, shepherd_task_id: `task_${n}`, checks_state: "failure", ...over,
});

export function world(prs: Array<Record<string, any>>, seed: Record<string, any[]> = {}) {
  const scheduled: Scheduled[] = [];
  const db = makeFakeDb({
    conversations: [{ _id: CONV, user_id: "user_1", is_private: true, title: "Work" }, { _id: "conv_2", user_id: "user_1", is_private: true, title: "Elsewhere" }],
    users: [{ _id: "user_1", github_username: "owner-login" }],
    pull_requests: prs.map((p) => pull(p.number, p)),
    agent_tasks: [...prs.map((p) => task(p.number)), ...armedTriggerRows("pr_review")],
    reviews: [], review_comments: [], tasks: [], external_events: [], github_app_installations: [],
    ...seed,
  });
  const ctx: any = { db, scheduler: recordingScheduler(scheduled) };
  const pr = (n: number) => db._tables.pull_requests.find((r: any) => r.number === n);
  const trig = (n: number) => db._tables.agent_tasks.find((r: any) => r._id === `task_${n}`);
  /** The triggers that hold a message nobody has read. */
  const armed = () => db._tables.agent_tasks.filter((t: any) => String(t._id).startsWith("task_") && t.status === "scheduled" && t.run_at != null).map((t: any) => t._id);
  /** What a daemon does: claims the trigger, and later reports the run done. */
  const claim = (n: number) => Object.assign(trig(n), { status: "running", firing_claimed_at: Date.now(), lease_holder: "daemon" });
  const finish = (n: number) => Object.assign(trig(n), { status: "scheduled", run_at: undefined, last_run_at: Date.now(), lease_holder: undefined });
  const comment = (n: number, id: string) => db._tables.review_comments.push({ _id: id, pull_request_id: `pr_${n}`, content: `say ${id}`, resolved: false, created_at: Date.now(), author_github_username: "samvit", author_association: "MEMBER", file_path: "a.ts", line_number: 1 });
  const promptOf = (id: string) => db._tables.agent_tasks.find((t: any) => t._id === id).prompt as string;
  /** Who is named by the one message that is armed. */
  const told = () => {
    if (armed().length !== 1) throw new Error(`expected one armed message, got ${armed().join(",") || "none"}`);
    const prompt = promptOf(armed()[0]);
    return [1, 2, 3, 4].filter((n) => prompt.includes(`PR #${n}:`));
  };
  return { ctx, db, scheduled, pr, trig, armed, claim, finish, comment, promptOf, told };
}

/** Three pull requests heard at once: PR 2 leads on its trigger, and the message sits there unread. */
export async function handedOver(extra: Array<Record<string, any>> = []) {
  setSystemTime(T0);
  const w = world([{ number: 1 }, { number: 2, checks_state: "success", mergeable: false }, { number: 3, checks_state: "success" }, ...extra]);
  w.comment(3, "c3");
  await wakeShepherd(w.ctx, "pr_3" as any, "review_comment_created", "samvit on a.ts:1");
  await wakeShepherd(w.ctx, "pr_1" as any, "check_failed", "lint failure");
  await wakeShepherd(w.ctx, "pr_2" as any, "conflict", "against main");
  await settleWakes(w.ctx, w.scheduled);
  return w;
}
