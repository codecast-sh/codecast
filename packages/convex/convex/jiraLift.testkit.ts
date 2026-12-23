// The world the round-5 Jira tests share (jiraLift, jiraLiftHeld, jiraInvariant): a held task whose issue gets a security level and
// loses it again, and a small Jira that keeps its own clock and applies the writes it is sent.
import { expect, setSystemTime } from "bun:test";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { internal } from "./_generated/api";
import { byUser, recordTaskChange } from "./lib/taskHistory";
import schema from "./schema";

export const SECRET = "Quarterly layoffs plan";
export const LEVEL = { id: "10200", name: "Staff only" };
export const tick = (ms = 60_000) => setSystemTime(Date.now() + ms);
export const open = (o: any = {}) => issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()), ...o });
export const secret = (o: any = {}) => open({ security: LEVEL, ...o });

/** A held task: the issue read once, in the first team's project. */
export async function held(o: any = {}) {
  const w = await world();
  const a = await w.mk("alpha");
  await w.apply(a.source, open(o));
  const [task] = await w.tasks();
  return { w, a, task, row: () => w.task(task._id) };
}

/** `fail` makes every write answer with that status: true is a 429. */
export type FakeState = { f: Record<string, any>; puts: any[]; fail: boolean | number; noAccount?: boolean };

/** Jira with state: a PUT is applied and stamps `updated` at the time it arrives, as Jira does. */
export function jira(f: Record<string, any>, o: Partial<FakeState> = {}): FakeState {
  const st: FakeState = { f: { updated: jt(Date.now()), ...f }, puts: [], fail: false, ...o };
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, st.f) };
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [transition("31", "Start", "In Progress", "indeterminate")] } };
    if (c.method === "GET" && c.path === "/rest/api/3/user/assignable/search" && st.noAccount) return { body: [] };
    if (st.fail) return { status: st.fail === true ? 429 : st.fail, body: { errorMessages: ["refused"] } };
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001") {
      st.puts.push(c.body);
      st.f.updated = jt(Date.now());
      const fields = c.body.fields ?? {};
      if (fields.summary !== undefined) st.f.summary = fields.summary;
      if (fields.description !== undefined) st.f.description = fields.description;
      if (c.body.update?.labels) {
        const set = new Set<string>(st.f.labels ?? []);
        for (const op of c.body.update.labels) op.add ? set.add(op.add) : set.delete(op.remove);
        st.f.labels = [...set];
      }
      return { status: 204 };
    }
    if (c.method === "POST" && c.path.endsWith("/transitions")) {
      st.f.status = { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } };
      st.f.updated = jt(Date.now());
      return { status: 204 };
    }
    return undefined;
  }));
  globalThis.fetch = fake.fetch;
  return st;
}

/** Every table of the database, as one string: for "this text is nowhere". The records Convex keeps of a scheduled job's arguments are the system's own and not in it (issue-sync.md S14, "Not reached"). */
export async function everywhere(w: Awaited<ReturnType<typeof world>>, _taskId?: any, skip: string[] = []): Promise<string> {
  // The sync log's outbox writes its rows a moment after a save, on a timer: what a save left there is looked at once it has been delivered, not when the machine is fast enough.
  await settle();
  for (let pass = 0; pass < 5; pass++) {
    const pending: any[] = await w.t.run(async (ctx: any) => await ctx.db.query("sync_outbox").withIndex("by_pending", (q: any) => q.eq("pending", true)).take(100));
    if (pending.length === 0) break;
    for (const row of pending) await w.t.mutation((internal as any).syncOutbox.drain, { id: row._id });
  }
  return await w.t.run(async (ctx: any) => {
    const out: Record<string, unknown> = {};
    for (const name of Object.keys((schema as any).tables)) {
      if (skip.includes(name)) continue;
      const rows = await ctx.db.query(name).collect();
      if (rows.length > 0) out[name] = rows;
    }
    return JSON.stringify(out);
  });
}

/** `skip` leaves tables out: a test that moves a task with a raw patch leaves the sync log's rows of its old workspace, which a real move replaces. */
export const expectNowhere = async (w: Awaited<ReturnType<typeof world>>, taskId: any, words: string[], skip: string[] = []) => {
  const all = await everywhere(w, taskId, skip);
  for (const word of words) expect(all).not.toContain(word);
};

const refs = () => (internal as any).kaneoWebhooks;
type World = Awaited<ReturnType<typeof world>>;

/** A local edit as the task mutations write it: the history row of a person, then the patch. */
export const edit = (w: World, a: { user: any }, id: any, field: string, value: any) => w.t.run(async (ctx: any) => {
  const task = await ctx.db.get(id);
  await recordTaskChange(ctx, id, byUser(a.user), [[field, task[field], value]] as any);
  await ctx.db.patch(id, { [field]: value });
});

/** A push of the fields, as the engine runs it. */
export const push = (w: World, id: any, fields: string[]) => w.t.action(internal.issueSync.pushTask, { task_id: id, fields });

/** A webhook delivery for the issue. */
export const deliver = (w: World, a: { source: any }, event = "jira:issue_updated", extra: Record<string, unknown> = {}) => w.t.action(refs().onJiraDelivery, { source_id: a.source, event, issue_id: "10001", ...extra });

/** A session started on the task, named after it as `spawnSessionForTask` names one. */
export const session = (w: World, a: { user: any; team: any }, task: any, over: Record<string, unknown> = {}) => w.t.run(async (ctx: any) => {
  const conversation = await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: `s${Math.random()}`, agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", ...over });
  const now = await ctx.db.get(task._id);
  await ctx.db.patch(task._id, { conversation_ids: [...(now.conversation_ids ?? []), conversation], first_linked_conversation: now.first_linked_conversation ?? conversation });
  return conversation;
});

export const conversation = (w: World, id: any) => w.t.run(async (ctx: any) => await ctx.db.get(id)) as Promise<any>;

/** Let the sync log catch up with the writes so far: it is written 25 ms after a save. */
export const flushLog = async (w: World) => {
  await new Promise((done) => setTimeout(done, 30));
  await w.t.finishInProgressScheduledFunctions();
};
