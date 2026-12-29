// An invented workspace past Convex's read limit, and an action context that
// charges reads the way Convex does: every query has 100 MB of its own, a row
// is charged whole whatever is used of it, and a page stops at its
// maximumBytesRead. Shared by the server test (orgInit.readLimit.test.ts) and
// the CLI's test of the two commands (packages/cli/src/orgInit.readLimit.test.ts).
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";

export const READ_LIMIT = 104_857_600;
const ARG_LIMIT = 16 * 1024 * 1024;
const ARRAY_LIMIT = 8192;

export const ME = "u".repeat(31) + "m";
export const MATE = "u".repeat(31) + "t";
export const OUTSIDER = "u".repeat(31) + "o";
export const TEAM = "teams_acme";
const WS = `team:${TEAM}`;
const H = 60 * 60 * 1000;
const D = 24 * H;

const many = (n: number, f: (i: number) => any) => Array.from({ length: n }, (_, i) => f(i));
// One string shared by every row that holds it: large to read, small to build.
const text = (bytes: number) => "x".repeat(bytes);

/** Rows per table, so a test names the counts it expects. */
export const BIG = { commits: 900, commits_in_window: 700, docs: 450, decisions: 1500, calls: 200, routines: 1200, plans: 150, tasks: 1600, roles: 4 } as const;

/** Six tables of 60 MB or more each, in the heavy fields the inputs never use. */
export function bigWorkspace(now: number): Record<string, any[]> {
  const patch = text(180_000), content = text(260_000), card = text(60_000), notes = text(350_000), prompt = text(55_000), body = text(420_000), description = text(12_000);
  const own = { user_id: ME, team_id: TEAM, workspace: WS };
  const conv = { user_id: ME, team_id: TEAM, status: "active", agent_type: "claude_code", is_private: false, created_at: 1, message_count: 5, git_root: "/repo/growth", git_remote_url: "git@github.com:acme/growth.git", project_path: "/repo/growth" };
  const tables: Record<string, any[]> = {};
  for (const name of Object.keys((schema as any).tables)) tables[name] = [];
  return Object.assign(tables, {
    users: [{ _id: ME, name: "Me", email: "me@x.ai" }, { _id: MATE, name: "Mate", email: "mate@x.ai" }, { _id: OUTSIDER, name: "Outsider", email: "o@x.ai" }],
    teams: [{ _id: TEAM, name: "Acme", features: { chat: true, calls: true, org: true } }],
    team_memberships: [
      { _id: "team_memberships_1", user_id: ME, team_id: TEAM, role: "admin", joined_at: 1 },
      { _id: "team_memberships_2", user_id: MATE, team_id: TEAM, role: "member", joined_at: 2 },
    ],
    // Every role looks after the same project: read once per role, its plans and tasks pass the limit alone.
    org_roles: many(BIG.roles, (i) => ({ _id: `org_roles_${i}`, user_id: ME, team_id: TEAM, host_user_id: ME, short_id: `or-${i}`, name: `Growth lead ${i}`, handle: `growth${i}`, status: "active", scope: { project_ids: ["projects_p"], plan_ids: [] }, reports_to: { kind: "user", user_id: ME }, created_at: 1, updated_at: 1 })),
    projects: [{ _id: "projects_p", ...own, short_id: "pr-1", title: "Growth", status: "active", project_path: "/repo/growth", created_at: 1, updated_at: now - H }],
    plans: many(BIG.plans, (i) => ({ _id: `plans_${i}`, ...own, project_id: "projects_p", short_id: `pl-${i}`, title: `Plan ${i}`, status: "active", body, created_at: 1, updated_at: now - i * H })),
    tasks: many(BIG.tasks, (i) => ({ _id: `tasks_${i}`, ...own, project_id: "projects_p", short_id: `ct-${i}`, source: "human", task_type: "task", priority: "medium", title: `Task ${i}`, description, status: i % 4 ? "open" : "done", created_at: 1, updated_at: now - i * 60_000 })),
    docs: many(BIG.docs, (i) => ({ _id: `docs_${i}`, ...own, title: `Doc ${i}`, content, doc_type: "note", created_at: 1, updated_at: now - i * H })),
    conversations: [
      { _id: "conversations_s1", ...conv, short_id: "jx1", session_id: "s1", title: "Growth session", started_at: now - 2 * D, updated_at: now - H },
      // Parked between runs: only its trigger leads to it.
      { _id: "conversations_weekly", ...conv, status: "completed", short_id: "jx2", session_id: "s2", title: "Weekly post", started_at: now - 40 * D, updated_at: now - 3 * D },
    ],
    agent_tasks: many(BIG.routines, (i) => ({ _id: `agent_tasks_${i}`, user_id: ME, short_id: `tr-${i}`, title: `Trigger ${i}`, prompt, status: "scheduled", schedule_type: i === BIG.routines - 1 ? "recurring" : "once", interval_ms: 7 * D, originating_conversation_id: "conversations_weekly", run_at: now + D })),
    commits: many(BIG.commits, (i) => ({
      _id: `commits_${i}`, team_id: TEAM, repository: "acme/growth", branch: "main", sha: `sha${i}`, message: `Change ${i}`, author_name: "Me", author_email: "me@x.ai", files_changed: 1, insertions: 1, deletions: 0,
      timestamp: i < BIG.commits_in_window ? now - i * 60_000 : now - 40 * D - i * 60_000,
      files: [{ filename: "packages/web/a.ts", status: "modified", additions: 1, deletions: 0, changes: 1, patch }],
    })),
    session_decisions: many(BIG.decisions, (i) => ({ _id: `session_decisions_${i}`, conversation_id: "conversations_s1", session_id: "s1", user_id: ME, team_id: TEAM, short_id: `sd-${i}`, question: "Which?", context_md: card, options: [{ label: "A" }, { label: "B" }], blocking: true, status: "answered", answer_index: 0, answered_by: { kind: "user", id: ME }, resolved_by: ME, created_at: now - i * 60_000, resolved_at: now - i * 60_000 })),
    transcripts: many(BIG.calls, (i) => ({ _id: `transcripts_${i}`, room_key: "channel:none", team_id: TEAM, started_by: MATE, status: "ended", started_at: now - i * H, notes: { text: notes }, recorded_people: [ME], routes: [], last_seq: 0 })),
  });
}

export type QueryCharge = { name: string; ask: string; bytes: number };
/** An action's ctx over the tables. `charges` holds what each query read; `fail` makes one throw, by its name and arguments. */
export function meteredAction(tables: Record<string, any[]>, opts: { as?: string; fail?: (name: string, args: any) => boolean } = {}) {
  const db = makeFakeDb(tables, { indexes: schemaIndexes(schema as any) });
  const sizes = new Map<string, number>();
  const sizeOf = (row: any): number => {
    const id = String(row._id);
    if (!sizes.has(id)) sizes.set(id, JSON.stringify(row).length);
    return sizes.get(id)!;
  };
  const charges: QueryCharge[] = [];

  const meteredDb = (charge: QueryCharge) => {
    const take = (rows: any[]) => {
      for (const r of rows) charge.bytes += sizeOf(r);
      if (charge.bytes > READ_LIMIT) throw new Error(`Too many bytes read in a single function execution (limit: ${READ_LIMIT} bytes)`);
    };
    let paginated = false;
    const wrap = (q: any): any => ({
      withIndex: (...a: any[]) => wrap(q.withIndex(...a)),
      withSearchIndex: (...a: any[]) => wrap(q.withSearchIndex(...a)),
      filter: (...a: any[]) => wrap(q.filter(...a)),
      order: (...a: any[]) => wrap(q.order(...a)),
      first: async () => { const r = await q.first(); if (r) take([r]); return r; },
      unique: async () => { const r = await q.unique(); if (r) take([r]); return r; },
      collect: async () => { const rows = await q.collect(); take(rows); return rows; },
      take: async (n: number) => { const rows = await q.take(n); take(rows); return rows; },
      paginate: async (o: any) => {
        if (paginated) throw new Error("a query may paginate once");
        paginated = true;
        const got = await q.paginate(o);
        let bytes = 0;
        const fit = got.page.findIndex((r: any) => (bytes += sizeOf(r)) >= (o.maximumBytesRead ?? Infinity)) + 1;
        const page = fit > 0 && fit < got.page.length ? await q.paginate({ ...o, numItems: fit }) : got;
        take(page.page);
        return page;
      },
      async *[Symbol.asyncIterator]() { for await (const r of q) { take([r]); yield r; } },
    });
    return {
      query: (table: string) => wrap(db.query(table)),
      get: async (id: any) => { const r = await db.get(id); if (r) take([r]); return r; },
      normalizeId: (table: string, id: string) => db.normalizeId(table, id),
    };
  };
  const checkValue = (x: any, where: string): void => {
    if (!x || typeof x !== "object") return;
    if (Array.isArray(x) && x.length > ARRAY_LIMIT) throw new Error(`Array length is too long in ${where} (${x.length} > ${ARRAY_LIMIT})`);
    for (const y of Array.isArray(x) ? x : Object.values(x)) checkValue(y, where);
  };
  const crossing = (x: any, where: string): any => {
    if (x === undefined || x === null) return x;
    checkValue(x, where);
    const json = JSON.stringify(x);
    if (json.length > ARG_LIMIT) throw new Error(`Value is too large in ${where} (${json.length} > ${ARG_LIMIT})`);
    return JSON.parse(json);
  };

  const auth = { getUserIdentity: async () => ({ subject: `${opts.as ?? ME}|session` }) };
  const run = async (ref: any, args: any): Promise<any> => {
    const name = getFunctionName(ref);
    const [file, fn] = name.split(":");
    const sent = crossing(args ?? {}, `the arguments of ${name}`);
    const charge: QueryCharge = { name, ask: sent.part ?? sent.ask?.part ?? sent.read?.table ?? "", bytes: 0 };
    charges.push(charge);
    if (opts.fail?.(name, sent)) throw new Error("Your request timed out");
    const mod = await import(`./${file}`);
    return crossing(await mod[fn!]._handler({ db: meteredDb(charge), auth, runQuery: run }, sent), `the answer of ${name}`);
  };
  return { ctx: { auth, runQuery: run } as any, charges, meteredDb };
}

/** `/cli/org/analysis-inputs` over the tables, as the route answers it. */
export async function analysisInputsOver(tables: Record<string, any[]>, opts: Parameters<typeof meteredAction>[1] = {}) {
  const { analysisInputs } = await import("./orgInit");
  const action = meteredAction(tables, opts);
  const answer = await (analysisInputs as any)._handler(action.ctx, { team_id: TEAM });
  return { answer: answer === null ? null : JSON.parse(JSON.stringify(answer)), charges: action.charges };
}
