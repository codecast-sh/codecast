// `cast pr shepherd on` for a pull request GitHub has and codecast does not yet:
// the webhook for a pull request opened a moment ago may still be on its way.
// Driven through /cli/pr/shepherd under convex-test, with GitHub faked at fetch.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const TOKEN = "member-token";
const OUTSIDER_TOKEN = "outsider-token";
const REPO = "acme/widgets";

const realFetch = globalThis.fetch;
let githubCalls: string[] = [];
let githubDown = false;

beforeEach(() => {
  githubCalls = [];
  githubDown = false;
  globalThis.fetch = (async (input: string | URL) => {
    const { pathname } = new URL(String(input));
    githubCalls.push(pathname);
    if (githubDown) return Response.json({ message: "unavailable" }, { status: 503 });
    if (pathname === `/repos/${REPO}/pulls/7`) {
      return Response.json({
        id: 700, number: 7, title: "Just opened", body: "", state: "open", draft: false,
        user: { login: "ada" }, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z",
        head: { ref: "fix/widget", sha: "a".repeat(40) }, base: { ref: "main", sha: "b".repeat(40) },
        labels: [], assignees: [], requested_reviewers: [], additions: 3, deletions: 1, changed_files: 1, commits: 1,
        mergeable: true, mergeable_state: "clean",
      });
    }
    if (pathname.startsWith(`/repos/${REPO}/pulls/7/`)) return Response.json([]);
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
});

afterEach(() => { globalThis.fetch = realFetch; });

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx: any) => {
    const now = Date.now();
    const person = async (name: string, token: string, shortId: string) => {
      const user_id = await ctx.db.insert("users", { name });
      const team_id = await ctx.db.insert("teams", { name, created_at: now, invite_code: name });
      await ctx.db.insert("team_memberships", { user_id, team_id, role: "member", joined_at: now });
      await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now });
      await ctx.db.insert("conversations", {
        user_id, team_id, agent_type: "claude_code", session_id: `${shortId}-session`, short_id: shortId,
        started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active",
      });
      return team_id;
    };
    const team_id = await person("member", TOKEN, "jx7mine");
    await person("outsider", OUTSIDER_TOKEN, "jx7them");
    await ctx.db.insert("github_app_installations", {
      team_id, installation_id: 42, account_login: "acme", account_type: "Organization", account_id: 1,
      repository_selection: "all", created_at: now, updated_at: now,
    });
    await ctx.db.insert("github_installation_tokens", { installation_id: 42, token: "app-token", expires_at: now + 3_600_000 });
  });
  const shepherd = async (number: number, opts: { token?: string; session?: string; action?: string; repository?: string } = {}) => {
    const response = await t.fetch("/cli/pr/shepherd", {
      method: "POST",
      body: JSON.stringify({
        api_token: opts.token ?? TOKEN, repository: opts.repository ?? REPO, number,
        action: opts.action ?? "on", bind_session: opts.session ?? "jx7mine",
      }),
    });
    const answer = { status: response.status, body: await response.json() };
    // The new row's merge-state read is scheduled; let it finish inside the test.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await t.finishInProgressScheduledFunctions();
    return answer;
  };
  const rows = () => t.run((ctx: any) => ctx.db.query("pull_requests").collect());
  return { shepherd, rows };
}

test("shepherding a pull request codecast has not heard of yet reads it from GitHub and binds the session", async () => {
  const { shepherd, rows } = await setup();
  const { status, body } = await shepherd(7);
  expect(status).toBe(200);
  expect(body.pull_request).toMatchObject({
    repository: REPO, number: 7, title: "Just opened", shepherd: { session_short_id: "jx7mine", enabled: true },
  });
  expect((await rows()).length).toBe(1);

  // Once the row is here, the same command asks GitHub nothing more.
  const asked = githubCalls.length;
  expect((await shepherd(7)).body.pull_request.number).toBe(7);
  expect(githubCalls.length).toBe(asked);
});

test("a number GitHub does not have, or cannot answer for, is still no match", async () => {
  const { shepherd, rows } = await setup();
  expect(await shepherd(8)).toEqual({ status: 200, body: { pull_request: null } });
  expect(githubCalls).toContain(`/repos/${REPO}/pulls/8`);
  githubDown = true;
  expect(await shepherd(7)).toEqual({ status: 200, body: { pull_request: null } });
  expect(await rows()).toEqual([]);
});

test("a caller whose teams do not have the repository gets no match, and GitHub is not asked", async () => {
  const { shepherd, rows } = await setup();
  expect(await shepherd(7, { token: OUTSIDER_TOKEN, session: "jx7them" })).toEqual({ status: 200, body: { pull_request: null } });
  expect(githubCalls).toEqual([]);
  expect(await rows()).toEqual([]);
});

test("a member naming a repository outside their installation gets no match without asking GitHub", async () => {
  const { shepherd } = await setup();
  expect(await shepherd(7, { repository: "other/widgets" })).toEqual({ status: 200, body: { pull_request: null } });
  expect(githubCalls).toEqual([]);
});
