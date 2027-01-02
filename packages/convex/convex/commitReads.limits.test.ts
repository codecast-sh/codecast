// A commit row can be almost 1 MiB, and anybody's checkout can record one under a public sha. A page of history, blame,
// the public pages, session search and the landed trace keep answering whatever stands on a sha. Run under Convex's own
// per-function limits.

import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { newResolveCaches, resolveCommitSessions } from "./lib/commitSessions";
import { recordCore } from "./landedChanges";
import { finderWithin } from "./lib/commitRows";
import { narrowByOperators } from "./sessionQuerySearch";
import { parseSessionQuery } from "@codecast/shared/search";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
/** More than one function may read, together. */
const MANY = 18;
const large = [{ filename: "gen/big.ts", status: "modified", additions: 1, deletions: 0, changes: 1, patch: "x".repeat(950_000) }];
const row = (sha: string, over: Record<string, any> = {}) => ({ sha, message: "words", author_name: "Oz", author_email: "oz@x.test", timestamp: 5, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, ...over });

async function world() {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  const insert = (table: string, value: Record<string, any>) => t.run((ctx) => (ctx.db as any).insert(table, value)) as Promise<any>;
  const user = await insert("users", { name: "Vic", email: "vic@home.test" });
  const team = await insert("teams", { name: "Vic team", created_at: 1, invite_code: "vic" });
  await insert("users", { name: "Oz", email: "oz@home.test" });
  await insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
  const session = await insert("conversations", { user_id: user, team_id: team, agent_type: "claude_code", session_id: "vic", title: "Ours", started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
  const elsewhere = await insert("teams", { name: "Oz team", created_at: 1, invite_code: "oz" });
  // Our row on each sha is the first, then everything others recorded on the first sha.
  await insert("commits", row(OTHER, { team_id: team, conversation_id: session }));
  for (let i = 0; i < MANY; i++) await insert("commits", row(SHA, { team_id: elsewhere, files: large }));
  return { t, insert, user, team, session, as: t.withIdentity({ subject: `${user}|session` } as any) };
}

test("a page of history answers, and the next commit keeps its session", async () => {
  const w = await world();
  await w.insert("github_app_installations", { team_id: w.team, installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: w.user, created_at: 1, updated_at: 1 });
  await w.insert("repo_cache", { team_id: w.team, repository: REPO, kind: "log", ref: "main", path: "#1#", fetched_at: Date.now(), content: JSON.stringify({ commits: [{ sha: SHA }, { sha: OTHER }] }) });
  const log: any = await w.as.query(api.repos.getLog, { repository: REPO, ref: "main" });
  expect(log.commits.map((c: any) => c.session?.title ?? null)).toEqual([null, "Ours"]);
});

test("the public page's sessions answer", async () => {
  const w = await world();
  const { by_sha } = await w.t.query(internal.repoSessions.publicCommitSessions, { repository: REPO, shas: [SHA, OTHER] });
  expect(Object.keys(by_sha)).toEqual([OTHER]);
});

test("blame answers", async () => {
  const w = await world();
  const found = await w.t.run((ctx) => resolveCommitSessions(ctx, w.user, [{ sha: SHA }, { sha: OTHER }], newResolveCaches()));
  expect(Object.keys(found)).toEqual([OTHER]);
});

test("blame answers when many edit rows start with the same characters", async () => {
  const w = await world();
  for (let i = 0; i < MANY; i++) await w.insert("file_changes", { conversation_id: w.session, message_id: await w.insert("messages", { conversation_id: w.session, role: "user", timestamp: 1 }), change_key: `k${i}`, seq: i, file_path: "x", change_type: "commit", commit_hash: "ccccccc", new_content: "x".repeat(950_000), timestamp: 1 });
  const found = await w.t.run((ctx) => resolveCommitSessions(ctx, w.user, [{ sha: "c".repeat(40) }], newResolveCaches()));
  expect(Object.keys(found)).toEqual(["c".repeat(40)]);
});

test("session search by commit answers", async () => {
  const w = await world();
  const search = (text: string) => w.t.run(async (ctx) => {
    const vic = (await ctx.db.get(w.user as Id<"users">))!;
    const found: any = await narrowByOperators(ctx as any, parseSessionQuery(text), { viewerId: vic._id, users: [vic], teamIds: [w.team], contentVisible: () => true });
    return found.candidates.map((c: any) => c.conv.title);
  });
  expect(await search(`commit:${SHA.slice(0, 9)}`)).toEqual([]);
  expect(await search(`commit:${OTHER}`)).toEqual(["Ours"]);
});

test("the landed trace records", async () => {
  const w = await world();
  const at = Date.now();
  await w.t.run((ctx) => recordCore(ctx, w.user, { team_id: w.team, repository: REPO, changes: [SHA, OTHER].map((sha) => ({ sha, subject: "s", committed_at: at })), fixes: [] }));
  const rows = await w.t.run((ctx) => ctx.db.query("landed_changes").collect());
  expect(rows.map((r) => r.conversation_id ?? null)).toEqual([null, w.session]);
});

test("the finder tests the row that exhausts either limit", async () => {
  async function* numbers() { yield 1; yield 2; }
  expect(await finderWithin(100, 2)(numbers(), (n) => n === 2)).toBe(2);
  expect(await finderWithin(1)(numbers(), (n) => n === 1)).toBe(1);
});

test("attribution and landing times share one read budget across distinct large commits", async () => {
  const w = await world();
  const changes = Array.from({ length: 10 }, (_, i) => ({ sha: String(i).repeat(40), subject: "s", committed_at: 5 }));
  for (const { sha } of changes) await w.insert("commits", row(sha, { team_id: w.team, files: large, main_at: 7 }));
  const result = await w.t.run((ctx) => recordCore(ctx, w.user, { team_id: w.team, repository: REPO, changes, fixes: [] }));
  expect(result.inserted).toBe(changes.length);
  const rows = await w.t.run((ctx) => ctx.db.query("landed_changes").collect());
  expect(rows.map((r) => r.sha)).toEqual(changes.map((c) => c.sha));
  expect(rows[0].landed_at).toBe(7); // Already seen during attribution.
  expect(rows[9].landed_at).toBe(5); // Beyond the shared budget.
});

test("a landing takes its time from the team's own row, never another team's", async () => {
  const w = await world();
  await w.insert("commits", row(SHA, { team_id: w.team, main_at: 9 }));
  const [theirs, ours] = ["c".repeat(40), SHA];
  await w.insert("commits", row(theirs, { main_at: 7 }));
  await w.t.run((ctx) => recordCore(ctx, w.user, { team_id: w.team, repository: REPO, changes: [theirs, ours].map((sha) => ({ sha, subject: "s", committed_at: 5 })), fixes: [] }));
  expect((await w.t.run((ctx) => ctx.db.query("landed_changes").collect())).map((r) => r.landed_at)).toEqual([5, 9]);
});
