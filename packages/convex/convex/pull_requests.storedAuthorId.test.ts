// A pull request row keeps the author's numeric GitHub id beside the login (lib/pullRequestAuthorFields). The places
// that work from the row alone match the person on it: the list backfill's commit linking, the author's token,
// linkPRToSession and the merge activity of updatePRState. A login can be renamed or taken over, so a row with an id
// never matches a user row whose id differs, and a row from before the field still matches on the login.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { getAuthorTokenForPR } from "./githubWebhooks";
import { mapPull } from "./githubApi";
import { ingestPull } from "./lib/pullIngest";
import { linkPRToSession, syncPRFromGitHub, updatePRCommits, updatePRState } from "./pull_requests";
import { makeFakeDb } from "./testDb";

const REPO = "codecast-sh/codecast";
const TEAM = "team_1";
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
// Built from pieces: no token-shaped literal in the repo.
const TOKEN = ["tok", "for", "test"].join("-");
const call = (fn: any, ctx: any, args: any) => fn._handler(ctx, args);

/** What the row says about its author. `id: undefined` is a row written before the field existed. */
type Author = { login: string; id?: string };
// Ana (id 100) signed in under "ana". The cases are what a pull request row can say about its author.
const RENAMED: Author = { login: "ana-renamed", id: "100" }; // she renamed her account: the row has the new login
const STRANGER: Author = { login: "ana", id: "200" }; // another person took the old login
const OLD_ROW: Author = { login: "ana" }; // a row from before the id was stored

function world(author: Author, extra: Record<string, any[]> = {}) {
  const scheduled: any[] = [];
  const db = makeFakeDb({
    users: [{ _id: "ana", name: "Ana", github_username: "ana", github_id: "100", email: "ana@example.com", github_access_token: TOKEN }],
    team_memberships: [{ _id: "m1", user_id: "ana", team_id: TEAM, role: "member" }],
    conversations: [{ _id: "conv_ana", user_id: "ana", team_id: TEAM, title: "Ana private", is_private: true, git_branch: "fix-thing", git_remote_url: `git@github.com:${REPO}.git`, updated_at: 1 }],
    file_changes: [{ _id: "fc_1", conversation_id: "conv_ana", commit_hash: SHA.slice(0, 7) }],
    commits: [],
    pull_request_parts: [],
    pull_requests: [{
      _id: "pr_1", team_id: TEAM, github_pr_id: 555, repository: REPO, number: 12, title: "A change", body: "", state: "open",
      head_ref: "fix-thing", author_github_username: author.login, ...(author.id ? { author_github_id: author.id } : {}),
      linked_session_ids: [], created_at: 1, updated_at: 1,
    }],
    ...extra,
  });
  const scheduler = { runAfter: async (_d: number, ref: any, args: any) => { scheduled.push({ name: getFunctionName(ref), args }); } };
  return { db, scheduler, scheduled, ctx: { db, scheduler } as any, pr: () => db._tables.pull_requests[0] };
}

describe("getAuthorTokenForPR", () => {
  const withSession = (author: Author) => {
    const w = world(author);
    w.pr().linked_session_ids = ["conv_ana"];
    return w;
  };
  test("a renamed author is found by the stored id", async () => {
    expect(await call(getAuthorTokenForPR, withSession(RENAMED).ctx, { pr_id: "pr_1" })).toBe(TOKEN);
  });
  test("the new owner of the old login gets no token of the old owner", async () => {
    expect(await call(getAuthorTokenForPR, withSession(STRANGER).ctx, { pr_id: "pr_1" })).toBeNull();
  });
  test("a row without the id still matches on the login", async () => {
    expect(await call(getAuthorTokenForPR, withSession(OLD_ROW).ctx, { pr_id: "pr_1" })).toBe(TOKEN);
  });
});

describe("linkPRToSession", () => {
  const run = async (author: Author) => {
    const w = world(author);
    await call(linkPRToSession, w.ctx, { pr_id: "pr_1", commit_shas: [SHA] });
    return w.pr().linked_session_ids;
  };
  test("a renamed author's session links through the stored id", async () => {
    expect(await run(RENAMED)).toEqual(["conv_ana"]);
  });
  test("the new owner of the old login links no private session of the old owner", async () => {
    expect(await run(STRANGER)).toEqual([]);
  });
  test("a row without the id still links on the login", async () => {
    expect(await run(OLD_ROW)).toEqual(["conv_ana"]);
  });
});

describe("updatePRState merge activity", () => {
  const actor = async (author: Author) => {
    const w = world(author);
    await call(updatePRState, w.ctx, { github_pr_id: 555, state: "merged", merged_at: 5 });
    return w.scheduled.find((s) => s.name === "teamActivity:recordTeamActivity")?.args.actor_user_id ?? null;
  };
  test("a renamed author's merge is recorded for them", async () => {
    expect(await actor(RENAMED)).toBe("ana");
  });
  test("a merge by the new owner of the old login is not recorded for the old owner", async () => {
    expect(await actor(STRANGER)).toBeNull();
  });
  test("a row without the id still records on the login", async () => {
    expect(await actor(OLD_ROW)).toBe("ana");
  });
});

describe("the list backfill (ingestPull)", () => {
  /** An open pull request GitHub's list returned, ingested into an empty table. */
  async function ingest(listed: { login: string; id?: string }) {
    const w = world(OLD_ROW);
    w.db._tables.pull_requests.length = 0;
    const handlers: Record<string, (a: any) => Promise<any>> = {
      "pull_requests:syncPRFromGitHub": (a) => call(syncPRFromGitHub, w.ctx, a),
      "pull_requests:updatePRCommits": (a) => call(updatePRCommits, w.ctx, a),
      "pull_requests:updatePRFiles": async () => null,
      "githubApi:getPRFiles": async () => ({ files: [], additions: 0, deletions: 0, changed_files: 0, commits_count: 1, base_ref: "main" }),
      "githubApi:listPRCommits": async () => [{ sha: SHA, message: "fix a thing" }],
    };
    const run = async (ref: any, args: any) => {
      const handler = handlers[getFunctionName(ref)];
      if (!handler) throw new Error(`unexpected call ${getFunctionName(ref)}`);
      return handler(args);
    };
    // What GitHub's list sends, through the real mapping: the id comes from `user.id`.
    const pull = mapPull({
      id: 555, number: 12, title: "A change", body: "", state: "open", draft: false, user: { login: listed.login, ...(listed.id ? { id: Number(listed.id) } : {}) },
      head: { sha: "h", ref: "fix-thing" }, base: { sha: "b", ref: "main" }, requested_reviewers: [], labels: [], assignees: [],
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:01Z", merged_at: null, closed_at: null, html_url: "",
    });
    await ingestPull({ runMutation: run, runAction: run, scheduler: w.scheduler }, { teamId: TEAM as any, repository: REPO, pull, token: "t", withFiles: true });
    return w;
  }
  test("the row stores the author's id", async () => {
    expect((await ingest(RENAMED)).pr().author_github_id).toBe("100");
  });
  test("a renamed author's commit links through the id", async () => {
    expect((await ingest(RENAMED)).pr().linked_session_ids).toEqual(["conv_ana"]);
  });
  test("the new owner of the old login links no private session of the old owner", async () => {
    expect((await ingest(STRANGER)).pr().linked_session_ids).toEqual([]);
  });
  test("a listing without an id still links on the login", async () => {
    const w = await ingest(OLD_ROW);
    expect(w.pr().linked_session_ids).toEqual(["conv_ana"]);
    expect(w.pr().author_github_id).toBeUndefined();
  });
  test("an old row gets the id on its next write and keeps it when a later write lacks it", async () => {
    const w = world(OLD_ROW);
    const fields = { team_id: TEAM, github_pr_id: 555, repository: REPO, number: 12, title: "A change", body: "", state: "open" as const, author_github_username: "ana", created_at: 1, updated_at: 5 };
    await call(syncPRFromGitHub, w.ctx, { ...fields, author_github_id: "100" });
    expect(w.pr().author_github_id).toBe("100");
    await call(syncPRFromGitHub, w.ctx, { ...fields, updated_at: 6 });
    expect(w.pr().author_github_id).toBe("100");
  });
});
