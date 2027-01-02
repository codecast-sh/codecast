// A commit row carries its patches and can be almost 1 MiB, and one sha stands once per team. What a push, a synced
// message or the commit page reads must not grow with other people's rows. Run under Convex's own per-function limits.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { commitBySha, livePlaceOf, mainCommitsAfter, workspaceMain } from "./deployTargetsState";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const SHA = "a".repeat(40);
const SHORT = SHA.slice(0, 9);
const TOKEN = "t".repeat(48);
/** More than one function may read, together. */
const MANY = 18;
const large = [{ filename: "gen/big.ts", status: "modified", additions: 1, deletions: 0, changes: 1, patch: "x".repeat(950_000) }];
const row = (sha: string, over: Record<string, any> = {}) => ({ sha, message: "their words", author_name: "Oz", author_email: "oz@x.test", timestamp: 5, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, ...over });

// Convex counts the rows a filter drops as read, convex-test does not. So a filter over the rows of a sha, or of a repository's main, is noted here.
const filtered: string[] = [];
let watching = false;
function watchFilters() {
  if (watching) return;
  watching = true;
  // convex-test's global answers through getters, for whichever test is running.
  const convex = (globalThis as any).Convex;
  (globalThis as any).Convex = {
    get asyncSyscall() { return convex.asyncSyscall; },
    get jsSyscall() { return convex.jsSyscall; },
    get syscall() {
      const syscall = convex.syscall;
      return (op: string, json: string) => {
        const query = op === "1.0/queryStream" ? JSON.parse(json).query : null;
        const index = String(query?.source?.indexName ?? "");
        if (/^commits\.by_((team_)?sha|(team_)?repository_main)$/.test(index) && query.operators.some((o: any) => o.filter)) filtered.push(index);
        return syscall(op, json);
      };
    },
  };
}
afterEach(() => { expect(filtered.splice(0)).toEqual([]); });

async function world() {
  const t = convexTest({ schema, modules: allModules, transactionLimits: true });
  watchFilters();
  const insert = (table: string, value: Record<string, any>) => t.run((ctx) => (ctx.db as any).insert(table, value)) as Promise<any>;
  const person = async (name: string) => {
    const user = await insert("users", { name, email: `${name}@home.test` });
    const team = await insert("teams", { name: `${name} team`, created_at: 1, invite_code: name });
    await insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    const session = await insert("conversations", { user_id: user, team_id: team, agent_type: "claude_code", session_id: name, started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
    return { user, team, session };
  };
  const vic = await person("vic");
  const oz = await person("oz");
  await insert("github_app_installations", { team_id: vic.team, installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: vic.user, created_at: 1, updated_at: 1 });
  /** Strangers' large rows, each in a team of its own, then as many with no team at all. */
  const strangers = async (sha: (i: number) => string) => {
    for (let i = 0; i < MANY; i++) {
      const team = await insert("teams", { name: `t${i}`, created_at: 1, invite_code: `t${i}` });
      await insert("commits", row(sha(i), { team_id: team, files: large, conversation_id: oz.session }));
    }
    for (let i = 0; i < MANY; i++) await insert("commits", row(sha(i), { files: large, conversation_id: oz.session }));
  };
  const push = async (shas: string[]) => {
    const event_id = await insert("github_webhook_events", {
      delivery_id: "d", event_type: "push", processed: false, created_at: Date.now(),
      payload: JSON.stringify({ ref: "refs/heads/main", before: "0".repeat(40), after: shas[shas.length - 1], repository: { full_name: REPO, default_branch: "main" }, pusher: { name: "vic" }, commits: shas.map((id) => ({ id, message: "our words", timestamp: "2026-01-01T00:00:00Z", author: { name: "Vic", email: "vic@acme.test" }, added: [], removed: [], modified: ["src/pay.ts"] })) }),
    });
    return await t.mutation(internal.githubWebhooks.processPushEvent, { event_id } as any) as any;
  };
  const own = (sha = SHA, over: Record<string, any> = {}) => insert("commits", row(sha, { message: "our words", team_id: vic.team, ...over }));
  const get = (id: any) => t.run((ctx) => ctx.db.get(id)) as Promise<any>;
  return { t, vic, oz, insert, strangers, push, own, get, as: (who: { user: any }) => t.withIdentity({ subject: `${who.user}|session` } as any) };
}

const onTheSha = () => SHA;
/** Different shas that start like SHA, sorting before it. */
const onThePrefix = (i: number) => SHORT + String(i).padStart(31, "0");

describe("strangers' large rows of a commit", () => {
  test("a push records the team's own row, and finds it the next time", async () => {
    const w = await world();
    await w.strangers(onTheSha);
    expect((await w.push([SHA])).commits_created).toBe(1);
    expect((await w.push([SHA])).commits_created).toBe(0);
  });

  test("a push of many commits, each with one such row and no team on it", async () => {
    const w = await world();
    const shas = Array.from({ length: MANY }, (_, i) => String(i + 10).repeat(20));
    for (const sha of shas) await w.insert("commits", row(sha, { files: large, conversation_id: w.oz.session }));
    expect((await w.push(shas)).commits_created).toBe(MANY);
  });

  for (const [where, sha] of [["the sha", onTheSha], ["the start of the sha", onThePrefix]] as const) {
    test(`on ${where}: a session's own commit output still syncs and is linked`, async () => {
      const w = await world();
      await w.strangers(sha);
      const id = await w.own();
      const { hashToken } = await import("./apiTokens");
      await w.insert("api_tokens", { user_id: w.vic.user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: Date.now() });
      const send = (message: Record<string, any>) => w.t.mutation(api.messages.addMessages, { conversation_id: w.vic.session, api_token: TOKEN, messages: [message] } as any);
      await send({ role: "assistant", content: "", message_uuid: "m1", timestamp: 10, tool_calls: [{ id: "c1", name: "Bash", input: JSON.stringify({ command: `git commit -m "our words"` }) }] });
      await send({ role: "user", content: "", message_uuid: "m2", timestamp: 11, tool_results: [{ tool_use_id: "c1", content: `[main ${SHORT}] our words\n 1 file changed` }] });
      expect((await w.get(id)).conversation_id).toBe(w.vic.session);
    });

    test(`on ${where}: the commit page and a deploy's lookup find the team's row`, async () => {
      const w = await world();
      await w.strangers(sha);
      const id = await w.own(SHA, { main_at: 7 });
      const me = w.as(w.vic);
      for (const named of [SHA, SHORT]) {
        expect((await me.query(api.commits.webGet, { sha: named, repository: REPO }) as any)._id).toBe(id);
        expect((await w.t.run((ctx) => commitBySha(ctx, `team:${w.vic.team}`, REPO, named)))?._id).toBe(id);
      }
      expect((await me.query(api.commits.getCommitBySha, { sha: SHA }) as any)._id).toBe(id);
      expect(await me.query(api.commits.neighbours, { repository: REPO, sha: SHA })).toEqual({ newer: null, older: null });
    });
  }

  test("without a row of the team's own, a live commit's place is unknown", async () => {
    const w = await world();
    await w.strangers(onTheSha);
    expect(await w.t.run((ctx) => livePlaceOf(ctx, `team:${w.vic.team}`, REPO, SHA, Date.now()))).toBeNull();
  });
});

describe("rows other teams file on the repository's main", () => {
  /** Large ones, placed after everything the team has. */
  const filed = async (w: Awaited<ReturnType<typeof world>>) => {
    for (let i = 0; i < MANY; i++) await w.insert("commits", row(String(i + 10).repeat(20), { team_id: w.oz.team, files: large, main_at: Date.now() + 86_400_000 + i }));
  };

  test("a push still goes through and is placed", async () => {
    const w = await world();
    await filed(w);
    expect((await w.push([SHA])).commits_created).toBe(1);
    const [mine] = await w.t.run((ctx) => ctx.db.query("commits").withIndex("by_team_sha", (q) => q.eq("team_id", w.vic.team).eq("sha", SHA)).collect());
    expect(mine.main_at).toBeGreaterThan(0);
  });

  test("what waits on main is the team's own, and none of theirs", async () => {
    const w = await world();
    await filed(w);
    const id = await w.own(SHA, { main_at: Date.now() - 1000 });
    const main = await w.t.run((ctx) => mainCommitsAfter(ctx, `team:${w.vic.team}`, REPO, null));
    expect([main.commits.map((c) => c._id), main.known, main.truncated]).toEqual([[id], true, false]);
  });
});

test("a main too large for one read says it was cut, and has no gap in it", async () => {
  const w = await world();
  const second = await w.insert("teams", { name: "second", created_at: 1, invite_code: "second" });
  await w.insert("team_memberships", { user_id: w.vic.user, team_id: second, role: "member", joined_at: 1 });
  const at = Date.now() - 1_000_000;
  // One team's commits are large and run out of room; the other's small ones stand between them.
  for (let i = 0; i < MANY; i++) await w.own(String(i + 10).repeat(20), { files: large, main_at: at + i * 10 });
  for (let i = 0; i < MANY; i++) await w.insert("commits", row(String(i + 50).repeat(20), { team_id: second, main_at: at + i * 10 + 5 }));
  const read = (order: "asc" | "desc", rows = 100) => w.t.run((ctx) => workspaceMain(ctx, `user:${w.vic.user}`, REPO, { after: 0, order, rows }));
  const all = Array.from({ length: MANY * 2 }, (_, i) => at + i * 5);
  for (const order of ["asc", "desc"] as const) {
    const { commits, cut } = await read(order);
    expect(cut).toBe(true);
    expect(commits.length).toBeGreaterThan(4);
    expect(commits.map((c) => c.main_at!)).toEqual((order === "asc" ? all : [...all].reverse()).slice(0, commits.length));
  }
  expect((await read("desc", 1)).commits.map((c) => c.main_at!)).toEqual([all.at(-1)!]);
});

test("a main with more commits than asked for, none of its teams over alone, says it was cut", async () => {
  const w = await world();
  const second = await w.insert("teams", { name: "second", created_at: 1, invite_code: "second" });
  await w.insert("team_memberships", { user_id: w.vic.user, team_id: second, role: "member", joined_at: 1 });
  for (let i = 0; i < 4; i++) await w.own(String(i + 10).repeat(20), { main_at: 1000 + i });
  await w.insert("commits", row("5".repeat(40), { team_id: second, main_at: 1010 }));
  const read = (rows: number) => w.t.run((ctx) => workspaceMain(ctx, `user:${w.vic.user}`, REPO, { after: 0, order: "asc", rows }));
  const [four, five] = [await read(4), await read(5)];
  expect([four.commits.length, four.cut, five.commits.length, five.cut]).toEqual([4, true, 5, false]);
});

test("a repository's log finds the viewer's own row behind other people's", async () => {
  const w = await world();
  await w.strangers(onTheSha);
  await w.own(SHA, { conversation_id: w.vic.session });
  await w.insert("repo_cache", { team_id: w.vic.team, repository: REPO, kind: "log", ref: "main", path: "#1#", fetched_at: Date.now(), content: JSON.stringify({ commits: [{ sha: SHA }] }) });
  const log: any = await w.as(w.vic).query(api.repos.getLog, { repository: REPO, ref: "main" });
  expect(log.commits[0].conversation_id).toBe(w.vic.session);
});

test("a person on many teams, all with large rows of the commit, still gets an answer", async () => {
  const w = await world();
  for (let i = 0; i < 12; i++) {
    const team = await w.insert("teams", { name: `m${i}`, created_at: 1, invite_code: `m${i}` });
    await w.insert("team_memberships", { user_id: w.vic.user, team_id: team, role: "member", joined_at: 1 });
    for (let n = 0; n < 2; n++) await w.insert("commits", row(SHA, { team_id: team, files: large, repository: `acme/other${n}` }));
  }
  const id = await w.own();
  for (const sha of [SHA, SHORT]) expect((await w.as(w.vic).query(api.commits.webGet, { sha, repository: REPO }) as any)._id).toBe(id);
});

test("a commit is recorded only under a full sha", async () => {
  const w = await world();
  const { repository: _r, ...commit } = row(SHA);
  const add = (sha: string) => w.as(w.vic).mutation(api.commits.addCommit, { ...commit, sha, conversation_id: w.vic.session } as any);
  for (const sha of [SHORT, `${SHORT}-made-up`, `${SHA}0`, "", "z".repeat(40)]) await expect(add(sha)).rejects.toThrow(/full sha/);
  expect(await add(SHA)).toBeTruthy();
});
