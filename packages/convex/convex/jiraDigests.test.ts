// The digests of a Jira task (issue-sync.md S14, "The digests") live in `issue_sync_digests`, never on the task, and nothing public returns a row of it: not a task read, not the sync log,
// not the CLI. The table's rows go with the task only (a source removed and added again finds them), and no public function may read it.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { adf } from "./lib/issueProviders/jira.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const NAMES = ["from_jira", "wrote_ever", "sent", "seen", "pushed_over"];
const TOKEN = "d".repeat(64);
const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };

/** A task Jira brought, edited here (so its `sent` and `wrote_ever` are set), given a level and lifted again (`pushed_over`, `from_jira` with its ever-lists), and a teammate of its team. */
async function walked() {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  const mate = await w.person(a, "Mate", "mate@example.test");
  await w.t.run(async (ctx: any) => { await ctx.db.insert("api_tokens", { user_id: mate, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW }); });
  const own = w.t.withIdentity({ subject: `${a.user}|s` });
  await own.mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, title: "Our own title", labels: ["mine"] }); await settle();
  tick(); await deliver(w, a); await settle();
  tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  const digests = await w.t.run(async (ctx: any) => await ctx.db.query("issue_sync_digests").collect());
  return { w, a, task, row, mate, digests, as: w.t.withIdentity({ subject: `${mate}|s` }), own };
}

/** Every digest name and every hash a row of the table holds: what no public answer may carry. */
const hashesOf = (digests: any[]) => digests.flatMap((d) => Object.entries(d).filter(([k]) => NAMES.includes(k)).flatMap(([, v]: any) => typeof v === "object" ? Object.values(v).flatMap((x: any) => typeof x === "string" ? x.split(" ") : []) : [String(v)]));

test("the digests exist, and no answer a teammate can read holds one of their names or any hash in them", async () => {
  const { w, a, task, digests, as } = await walked();
  expect(digests).toHaveLength(1);
  const hashes = hashesOf(digests).filter((h) => h.length > 3);
  expect(hashes.length).toBeGreaterThan(2);
  expect(hashes).toContain(textHash("Our own title"));
  const answers: Record<string, unknown> = {
    webGet: await as.query(api.tasks.webGet, { id: task._id }),
    webGetByIds: await as.query(api.tasks.webGetByIds, { ids: [task._id] }),
    webList: await as.query(api.tasks.webList, { workspace: "team", team_id: a.team }),
    webListPaginated: await as.query(api.tasks.webListPaginated, { workspace: "team", team_id: a.team, paginationOpts: { numItems: 50, cursor: null } }),
    webTeamList: await as.query(api.tasks.webTeamList, {}),
    list: await w.t.query(api.tasks.list, { api_token: TOKEN, team: true }),
    listPage: await w.t.query(api.tasks.listPage, { api_token: TOKEN, team: true, cursor: null }),
    get: await w.t.query(api.tasks.get, { api_token: TOKEN, id: task._id }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const text = JSON.stringify(answer);
    expect(text, name).toContain("Our own title");
    for (const key of NAMES) expect(text, `${name} carries ${key}`).not.toContain(`"${key}"`);
    for (const h of hashes) expect(text, `${name} carries a digest`).not.toContain(h);
  }
});

test("the sync log a teammate reads, in every scope, holds no digest either", async () => {
  const { w, a, mate, digests } = await walked();
  const hashes = hashesOf(digests).filter((h) => h.length > 3);
  const as = w.t.withIdentity({ subject: `${mate}|s` });
  let rows = 0;
  for (const scope_key of [`team:${a.team}`, `user:${mate}`, `user:${a.user}`]) {
    const page: any = await as.query(api.syncLog.getRange, { scope_key, from: 0, limit: 1000, cargo: true });
    rows += page.actions?.length ?? 0;
    const text = JSON.stringify(page);
    for (const key of NAMES) expect(text).not.toContain(`"${key}"`);
    for (const h of hashes) expect(text).not.toContain(h);
  }
  expect(rows).toBeGreaterThan(0);
});

test("the task record itself never holds a digest, and a patch of it that carries them hands them to the table", async () => {
  const { w, task } = await walked();
  const raw = await w.raw(task._id);
  for (const key of NAMES) expect(raw.external, key).not.toHaveProperty(key);
  expect(JSON.stringify(raw)).not.toContain(textHash("Our own title"));
});

test("a task deleted takes its digests with it", async () => {
  const { w, task, row } = await walked();
  const short_id = (await row()).short_id;
  expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length)).toBe(1);
  await w.t.mutation(internal.tasks.adminDeleteTask, { short_id });
  expect(await w.raw(task._id)).toBeNull();
  expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length)).toBe(0);
});

test("a team deleted takes the digests of its Jira tasks with it", async () => {
  const { w, a, task, own } = await walked();
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(a.team, { name: "Acme", policy: { regulated_data: true } });
    const seat = (await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", a.team)).collect()).find((m: any) => m.user_id === a.user);
    if (seat) await ctx.db.patch(seat._id, { role: "admin" });
    else await ctx.db.insert("team_memberships", { user_id: a.user, team_id: a.team, role: "admin", joined_at: NOW });
  });
  expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length)).toBe(1);
  await own.mutation(api.regulatedDeletion.destroyTeam, { team_id: a.team, confirm_name: "Acme" });
  await settle();
  expect(await w.t.run(async (ctx: any) => (await ctx.db.query("data_deletions").collect()).map((d: any) => d.status))).toEqual(["done"]);
  expect(await w.raw(task._id)).toBeNull();
  expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length)).toBe(0);
});

/** The source of `a` removed (from the web or from the CLI) and added again as a new row, as a person who removed a project and added it back does. */
async function removedAndAdded(w: any, a: any, own: any, cli: boolean) {
  const { _id, _creationTime, ...src } = await w.t.run(async (ctx: any) => await ctx.db.get(a.source));
  if (cli) {
    await w.t.run(async (ctx: any) => { await ctx.db.insert("api_tokens", { user_id: a.user, token_hash: await hashToken(TOKEN), name: "own", created_at: NOW, last_used_at: NOW }); });
    await w.t.mutation(api.issueSync.cliRemoveSource, { api_token: TOKEN, id: a.source });
  } else await own.mutation(api.issueSync.removeSource, { id: a.source });
  await settle();
  const source = await w.t.run(async (ctx: any) => await ctx.db.insert("issue_sync_sources", src));
  return { ...a, source };
}

// The rows go with their task only: a source removed and added again finds what Jira said still on record, so a level that comes next redacts it as before.
test("a source removed keeps the digests of its tasks, from the web and from the CLI", async () => {
  for (const cli of [false, true]) {
    const { w, a, task, own } = await walked();
    const before = await w.t.run(async (ctx: any) => await ctx.db.query("issue_sync_digests").collect());
    expect(before.length).toBe(1);
    if (cli) {
      await w.t.run(async (ctx: any) => { await ctx.db.insert("api_tokens", { user_id: a.user, token_hash: await hashToken(TOKEN), name: "own", created_at: NOW, last_used_at: NOW }); });
      await w.t.mutation(api.issueSync.cliRemoveSource, { api_token: TOKEN, id: a.source });
    } else await own.mutation(api.issueSync.removeSource, { id: a.source });
    await settle();
    expect(await w.t.run(async (ctx: any) => await ctx.db.query("issue_sync_digests").collect()), cli ? "cli" : "web").toEqual(before);
    expect(await w.raw(task._id)).not.toBeNull();
  }
});

for (const cli of [false, true]) for (const levelFirst of [false, true]) {
  test(`a source removed and added again: ${levelFirst ? "the level already set when it is back" : "a read, then a level"}, ${cli ? "cli" : "web"}`, async () => {
    const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
    const own = w.t.withIdentity({ subject: `${a.user}|s` });
    await own.mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, title: "Our own title" }); await settle();
    const b = await removedAndAdded(w, a, own, cli);
    if (levelFirst) { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await w.apply(b.source, secret({ summary: "Our own title" })); await settle(); }
    else {
      tick(); await w.apply(b.source, open({ summary: "Our own title" })); await settle();
      tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await w.apply(b.source, secret({ summary: "Our own title" })); await settle();
    }
    const r = await row();
    expect(r.title).toBe("Our own title");
    expect(r.description ?? "").not.toContain("The details");
    expect(r.labels ?? []).not.toContain("hr");
    expect(await everywhere(w, task._id, ["sync_actions", "sync_outbox", "sync_heads", "change_log"])).not.toContain(SECRET);
  });
}

// Nothing public reads the table: only the engine's own functions and the helpers they share (lib/issueDigests) do.
test("no public function reads the digests table", () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) { if (!["_generated", "node_modules"].includes(e.name)) walk(p); } else if (/\.ts$/.test(e.name) && !/\.test\.ts$|testkit\.ts$/.test(e.name)) files.push(p); } };
  walk(join(import.meta.dir));
  const allowed = new Set(["issueSyncSchema.ts", "schema.ts", join("lib", "issueDigests.ts")].map((f) => join(import.meta.dir, f)));
  const users = files.filter((f) => !allowed.has(f) && /issue_sync_digests|withDigests|patchWithDigests|saveDigests/.test(readFileSync(f, "utf8")));
  expect(users.map((f) => f.slice(import.meta.dir.length + 1)).sort()).toEqual(["issuePush.ts", "issueSync.ts", "lib/deletionPlans.ts", "lib/issueRestricted.ts", "tasks.ts"]);
  // In those files each use sits inside an internal function or a helper, never a public handler: a `query(`, `mutation(` or `action(` block naming one fails.
  for (const f of users) {
    const text = readFileSync(f, "utf8");
    const blocks = text.split(/\n(?=export const \w+ = (?:query|mutation|action)\()/).slice(1);
    for (const b of blocks) expect(b.split(/\n(?=export |async function |function |const \w+ = )/)[0], `${f}: ${b.slice(0, 60)}`).not.toMatch(/issue_sync_digests|withDigests|patchWithDigests|saveDigests/);
  }
});

/** Every non-test convex source file. */
function sources(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) { if (!["_generated", "node_modules"].includes(e.name)) walk(p); } else if (/\.ts$/.test(e.name) && !/\.test\.ts$|testkit\.ts$/.test(e.name)) files.push(p); } };
  walk(import.meta.dir);
  return files;
}

// A task's `external` carries no digests: they ride on the merged record the engine loads (`withDigests`), so a plain write of that record would put them back on the task a teammate reads.
// Every write of a task's `external` goes through lib/issueDigests (`patchExternal`, `patchWithDigests`), apart from the one insert of a task that Jira brought, which has none yet.
test("no plain write of a task's external outside lib/issueDigests", () => {
  const found: string[] = [];
  for (const f of sources()) {
    const text = readFileSync(f, "utf8");
    for (const m of text.matchAll(/\bdb\.(patch|replace|insert)\(/g)) {
      const stmt = text.slice(m.index!, text.indexOf(";\n", m.index!));
      const target = stmt.slice(stmt.indexOf("(") + 1).split(",")[0].trim();
      const task = (/task/i.test(target) && !/comment/i.test(target)) || target === '"tasks"';
      if (task && /\bexternal\b/.test(stmt)) found.push(`${f.slice(import.meta.dir.length + 1)}: ${m[1]}(${target}`);
    }
  }
  expect(found.sort()).toEqual(['issueSync.ts: insert("tasks"', "lib/issueDigests.ts: patch(task_id", "lib/issueDigests.ts: patch(task_id"].sort());
});

// A push whose lease went to another push stamps itself lost: that write used to carry the merged record, hashes and all, onto the task.
test("a push that lost its lease leaves no digest on the task row or in an answer a teammate reads", async () => {
  const { w, a, task, mate } = await walked();
  const inner = globalThis.fetch; let n = 0;
  await edit(w, a, task._id, "title", "First");
  globalThis.fetch = (async (i: any, init: any) => {
    if (init?.method === "PUT" && ++n === 1) {
      const r = await inner(i, init); tick(6 * 60_000);
      await edit(w, a, task._id, "title", "Second");
      await holding(async () => { await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }); });
      return r;
    }
    return inner(i, init);
  }) as any;
  await holding(async () => { await push(w, task._id, ["title"]); });
  const ext = (await w.raw(task._id)).external;
  for (const k of NAMES) expect(ext, k).not.toHaveProperty(k);
  const got = JSON.stringify(await w.t.withIdentity({ subject: `${mate}|s` }).query(api.tasks.webGetByIds, { ids: [task._id] }));
  for (const k of NAMES) expect(got, k).not.toContain(`"${k}"`);
  expect(got).not.toContain('"titles_ever"');
});
