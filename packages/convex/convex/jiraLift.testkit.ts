// The world the round-5 Jira tests share (jiraLift, jiraLiftHeld, jiraInvariant): a held task whose issue gets a security level and
// loses it again, and a small Jira that keeps its own clock and applies the writes it is sent.
import { expect, setSystemTime } from "bun:test";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { jt, world } from "./jira.world.testkit";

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

export type FakeState = { f: Record<string, any>; puts: any[]; fail: boolean };

/** Jira with state: a PUT is applied and stamps `updated` at the time it arrives, as Jira does. */
export function jira(f: Record<string, any>, o: Partial<FakeState> = {}): FakeState {
  const st: FakeState = { f: { updated: jt(Date.now()), ...f }, puts: [], fail: false, ...o };
  const fake = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, st.f) };
    if (c.method === "GET" && c.path.endsWith("/transitions")) return { body: { transitions: [transition("31", "Start", "In Progress", "indeterminate")] } };
    if (st.fail) return { status: 429, body: {} };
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

/** Every copy codecast keeps of the task, as one string: for "this text is nowhere". */
export async function everywhere(w: Awaited<ReturnType<typeof world>>, taskId: any): Promise<string> {
  return JSON.stringify({
    task: await w.task(taskId),
    comments: await w.comments(),
    history: await w.history(),
    events: await w.t.run(async (ctx: any) => await ctx.db.query("external_events").collect()),
    notes: await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect()),
    conversations: await w.t.run(async (ctx: any) => await ctx.db.query("conversations").collect()),
  });
}

export const expectNowhere = async (w: Awaited<ReturnType<typeof world>>, taskId: any, words: string[]) => {
  const all = await everywhere(w, taskId);
  for (const word of words) expect(all).not.toContain(word);
};
