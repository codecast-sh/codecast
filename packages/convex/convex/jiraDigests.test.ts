// The digests of a Jira task (issue-sync.md S14, "The digests") live in `issue_sync_digests`, never on the task, and nothing public returns a row of it: not a task read, not the sync log,
// not the CLI. The table's rows go with the task and with its source, and no public function may read it.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, held, jira, open, tick } from "./jiraLift.testkit";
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

test("a source removed takes the digests of its tasks, from the web and from the CLI", async () => {
  for (const cli of [false, true]) {
    const { w, a, task, own } = await walked();
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length)).toBe(1);
    if (cli) {
      await w.t.run(async (ctx: any) => { await ctx.db.insert("api_tokens", { user_id: a.user, token_hash: await hashToken(TOKEN), name: "own", created_at: NOW, last_used_at: NOW }); });
      await w.t.mutation(api.issueSync.cliRemoveSource, { api_token: TOKEN, id: a.source });
    } else await own.mutation(api.issueSync.removeSource, { id: a.source });
    await settle();
    expect(await w.t.run(async (ctx: any) => (await ctx.db.query("issue_sync_digests").collect()).length), cli ? "cli" : "web").toBe(0);
    expect(await w.raw(task._id)).not.toBeNull();
  }
});

// Nothing public reads the table: only the engine's own functions and the helpers they share (lib/issueDigests) do.
test("no public function reads the digests table", () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) { if (!["_generated", "node_modules"].includes(e.name)) walk(p); } else if (/\.ts$/.test(e.name) && !/\.test\.ts$|testkit\.ts$/.test(e.name)) files.push(p); } };
  walk(join(import.meta.dir));
  const allowed = new Set(["issueSyncSchema.ts", "schema.ts", join("lib", "issueDigests.ts")].map((f) => join(import.meta.dir, f)));
  const users = files.filter((f) => !allowed.has(f) && /issue_sync_digests|withDigests|patchWithDigests|saveDigests|dropDigests/.test(readFileSync(f, "utf8")));
  expect(users.map((f) => f.slice(import.meta.dir.length + 1)).sort()).toEqual(["issuePush.ts", "issueSync.ts", "lib/issueRestricted.ts", "tasks.ts"]);
  // In those files each use sits inside an internal function or a helper, never a public handler: a `query(`, `mutation(` or `action(` block naming one fails.
  for (const f of users) {
    const text = readFileSync(f, "utf8");
    const blocks = text.split(/\n(?=export const \w+ = (?:query|mutation|action)\()/).slice(1);
    for (const b of blocks) expect(b.split(/\n(?=export |async function |function |const \w+ = )/)[0], `${f}: ${b.slice(0, 60)}`).not.toMatch(/issue_sync_digests|withDigests|patchWithDigests|saveDigests|dropDigests/);
  }
});
