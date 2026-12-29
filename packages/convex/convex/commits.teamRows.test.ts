// One commit sha, more than one workspace. A row belongs to the team or person
// that recorded it, and GitHub's word on a commit replaces a checkout's.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { linkLocalCommitToConversation } from "./lib/commitRows";

const SHA = "a".repeat(40);
const REPO = "acme/app";
const FILES = [{ filename: "src/pay.ts", status: "modified", additions: 1, deletions: 0, changes: 1, patch: "+team diff" }];
const ROW = { sha: SHA, message: "real message", author_name: "Vic", author_email: "vic@acme.test", timestamp: 5, files_changed: 1, insertions: 1, deletions: 0 };

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const person = async (name: string) => {
      const user = await db.insert("users", { name, email: `${name}@home.test` });
      const team = await db.insert("teams", { name: `${name} team`, created_at: 1, invite_code: name });
      await db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
      await db.insert("directory_team_mappings", { user_id: user, path_prefix: `/src/${name}`, team_id: team, auto_share: true, created_at: 1 });
      const session = await db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: name, started_at: 1, updated_at: 1, message_count: 0, is_private: true, status: "active" });
      return { user, team, session };
    };
    const vic = await person("vic");
    const other = await person("other");
    await db.insert("github_app_installations", { team_id: vic.team, installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: vic.user, created_at: 1, updated_at: 1 });
    return { vic, other };
  });
  const as = (user: any) => t.withIdentity({ subject: `${user}|session` } as any);
  const teamCommit = (over: Record<string, any> = {}) => t.run((ctx) => (ctx.db as any).insert("commits", { ...ROW, repository: REPO, team_id: ids.vic.team, files: FILES, ...over }));
  const push = async () => {
    const event_id = await t.run((ctx) => (ctx.db as any).insert("github_webhook_events", {
      delivery_id: "d", event_type: "push", processed: false, created_at: Date.now(),
      payload: JSON.stringify({ ref: "refs/heads/main", before: "0".repeat(40), after: SHA, repository: { full_name: REPO, default_branch: "main" }, pusher: { name: "vic" }, commits: [{ id: SHA, message: "real message", timestamp: "2026-01-01T00:00:00Z", author: { name: "Vic", email: "vic@acme.test" }, added: [], removed: [], modified: ["src/pay.ts"] }] }),
    }));
    await t.mutation(internal.githubWebhooks.processPushEvent, { event_id } as any);
  };
  const publish = (who: "vic" | "other", commit: Record<string, any> = {}) => as(ids[who].user).mutation(api.repos.ingestLocal, {
    root: `/src/${who}`, repository: REPO, rows: [],
    commits: [{ ...ROW, message: `${who}'s words`, files: [{ filename: "src/pay.ts", additions: 7, deletions: 3 }], insertions: 7, deletions: 3, ...commit }],
  } as any);
  const rows = () => t.run((ctx) => ctx.db.query("commits").collect());
  return { t, ids, as, teamCommit, push, publish, rows };
}

describe("a commit row belongs to whoever recorded it", () => {
  test("linking needs access to the commit, and one out of reach answers like one that is not there", async () => {
    const w = await world();
    const id = await w.teamCommit();
    const link = (who: "vic" | "other", sha = SHA) => w.as(w.ids[who].user).mutation(api.commits.linkCommitToSession, { commit_sha: sha, conversation_id: w.ids[who].session });
    await expect(link("other")).rejects.toThrow(/not found/);
    await expect(link("other", "b".repeat(40))).rejects.toThrow(/not found/);
    expect(await w.as(w.ids.other.user).query(api.commits.getCommitBySha, { sha: SHA })).toBeNull();
    expect(await link("vic")).toBe(id);
    expect((await w.rows())[0].conversation_id).toBe(w.ids.vic.session);
  });

  test("a session that prints a sha is linked only to a commit its owner can read", async () => {
    const w = await world();
    await w.teamCommit();
    await w.t.run((ctx) => linkLocalCommitToConversation(ctx, w.ids.other.session, SHA.slice(0, 7)));
    expect((await w.rows())[0].conversation_id).toBeUndefined();
    await w.t.run((ctx) => linkLocalCommitToConversation(ctx, w.ids.vic.session, SHA.slice(0, 7)));
    expect((await w.rows())[0].conversation_id).toBe(w.ids.vic.session);
  });

  test("a short sha finds the person's own rows however many other teams hold the commit", async () => {
    const w = await world();
    const others = (n: number, over: Record<string, any> = {}) => w.t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        const team = await (ctx.db as any).insert("teams", { name: `t${i}`, created_at: 1, invite_code: `t${i}` });
        await (ctx.db as any).insert("commits", { ...ROW, repository: REPO, team_id: team, ...over });
      }
    });
    const read = (sha: string) => w.as(w.ids.vic.user).query(api.commits.webGet, { sha, repository: REPO }) as Promise<any>;
    await others(30);
    await others(30, { conversation_id: w.ids.other.session });
    expect(await read(SHA.slice(0, 7))).toBeNull();
    const id = await w.teamCommit();
    expect((await read(SHA.slice(0, 7)))._id).toBe(id);
    expect((await read(SHA))._id).toBe(id);
    // The session's link finds it too, and a session with no team looks through its owner's teams.
    await w.t.run((ctx) => linkLocalCommitToConversation(ctx, w.ids.vic.session, SHA.slice(0, 7)));
    expect((await w.rows()).filter((r) => r.conversation_id === w.ids.vic.session).map((r) => r._id)).toEqual([id]);
  });

  test("a short sha still finds a commit that only the person's own session names", async () => {
    const w = await world();
    await w.t.run(async (ctx) => { for (let i = 0; i < 30; i++) await (ctx.db as any).insert("commits", { ...ROW, repository: REPO, team_id: w.ids.other.team }); });
    const id = await w.teamCommit({ team_id: undefined, conversation_id: w.ids.vic.session });
    const seen: any = await w.as(w.ids.vic.user).query(api.commits.webGet, { sha: SHA.slice(0, 7), repository: REPO });
    expect(seen._id).toBe(id);
  });

  test("a checkout publishing the same sha to another team gets a row of its own", async () => {
    const w = await world();
    await w.teamCommit();
    await w.publish("other", { message: `x\n\nCodecast-Session: ${w.ids.other.session}` });
    const [mine, theirs] = await w.rows();
    expect(mine).toMatchObject({ team_id: w.ids.vic.team, message: "real message", files: FILES });
    expect(mine.conversation_id).toBeUndefined();
    expect(theirs).toMatchObject({ team_id: w.ids.other.team });
    const seen: any = await w.as(w.ids.other.user).query(api.commits.webGet, { sha: SHA, repository: REPO });
    expect(seen._id).toBe(theirs._id);
  });

  test("activity from a checkout touches only its own team's row and event", async () => {
    const w = await world();
    await w.teamCommit();
    const record = (who: "vic" | "other") => w.as(w.ids[who].user).mutation(api.gitActivity.recordLocal, {
      root: `/src/${who}`, repository: REPO,
      events: [{ kind: "commit", old_sha: "0".repeat(40), new_sha: SHA, at: 5, actor_name: who, actor_email: "", message: `${who}'s words`, commit: { ...ROW, message: `${who}'s words` }, conversation_id: w.ids[who].session }],
    } as any);
    await record("other");
    expect((await w.rows())[0].conversation_id).toBeUndefined();
    await record("vic");
    const events = await w.t.run((ctx) => ctx.db.query("external_events").collect());
    expect(events.map((e) => String(e.team_id)).sort()).toEqual([String(w.ids.vic.team), String(w.ids.other.team)].sort());
  });

  test("a checkout's answer to a diff request lands on the asking team's row", async () => {
    const w = await world();
    await w.publish("other");
    await w.teamCommit({ files: undefined });
    const request_id = await w.t.run((ctx) => (ctx.db as any).insert("repo_read_requests", { team_id: w.ids.other.team, repository: REPO, kind: "commit", ref: SHA, path: "", requested_by: w.ids.other.user, status: "pending", created_at: 1, updated_at: 1 }));
    await w.as(w.ids.other.user).mutation(api.repos.answerLocalRead, { request_id, commit: { files: FILES, additions: 1, deletions: 0 } } as any);
    const rows = await w.rows();
    expect(rows.find((r) => r.team_id === w.ids.vic.team)!.files).toBeUndefined();
    expect(rows.find((r) => r.team_id === w.ids.other.team)!.files![0].patch).toBe("+team diff");
  });
});

describe("GitHub's word replaces a client's", () => {
  test("a push leaves another person's row alone and records the team's own", async () => {
    const w = await world();
    await w.as(w.ids.other.user).mutation(api.commits.addCommit, { ...ROW, message: "other words", repository: REPO, conversation_id: w.ids.other.session, files: [{ ...FILES[0], filename: "README.md" }] });
    await w.push();
    const seen: any = await w.as(w.ids.vic.user).query(api.commits.webGet, { sha: SHA, repository: REPO });
    expect(seen).toMatchObject({ message: "real message", team_id: w.ids.vic.team, from_github: true });
    expect(seen.files.map((f: any) => f.filename)).toEqual(["src/pay.ts"]);
    const theirs: any = await w.as(w.ids.other.user).query(api.commits.getCommitBySha, { sha: SHA });
    expect(theirs).toMatchObject({ message: "other words" });
    expect(theirs.team_id).toBeUndefined();
    const state = await w.t.query(internal.commits.commitFilesState, { repository: REPO, sha: SHA, team_ids: [w.ids.vic.team] });
    expect(state).toMatchObject({ commit_id: seen._id, has_files: false });
  });

  test("a push over the team's own checkout row takes GitHub's words and keeps matching line counts", async () => {
    const w = await world();
    await w.publish("vic");
    await w.push();
    const rows = await w.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ message: "real message", from_github: true, insertions: 7, deletions: 3, files: [{ filename: "src/pay.ts", additions: 7, deletions: 3 }] });
  });

  test("a push drops files and a diff GitHub did not name", async () => {
    const w = await world();
    await w.teamCommit({ message: "other words", files: [{ ...FILES[0], filename: "README.md", patch: "+x" }] });
    await w.push();
    const [row] = await w.rows();
    expect(row.message).toBe("real message");
    expect(row.files).toEqual([{ filename: "src/pay.ts", status: "modified", additions: 0, deletions: 0, changes: 0 }]);
  });

  test("after the push, a checkout changes neither the words nor the diff", async () => {
    const w = await world();
    await w.push();
    const [before] = await w.rows();
    await w.publish("vic");
    const request_id = await w.t.run((ctx) => (ctx.db as any).insert("repo_read_requests", { team_id: w.ids.vic.team, repository: REPO, kind: "commit", ref: SHA, path: "", requested_by: w.ids.vic.user, status: "pending", fallback_installation_id: 1, fallback_team_id: w.ids.vic.team, created_at: 1, updated_at: 1 }));
    const answer = await w.as(w.ids.vic.user).mutation(api.repos.answerLocalRead, { request_id, commit: { files: [{ ...FILES[0], patch: "+other" }], additions: 9, deletions: 9 } } as any);
    expect(answer).toEqual({ ok: false, reason: "github" });
    const [after] = await w.rows();
    expect({ message: after.message, files: after.files, insertions: after.insertions }).toEqual({ message: before.message, files: before.files, insertions: before.insertions });
    // Still open, so GitHub answers it when the grace timer fires.
    expect(await w.t.run((ctx) => ctx.db.get(request_id))).not.toBeNull();
  });

  test("a diff fetched from GitHub survives the next push", async () => {
    const w = await world();
    await w.push();
    const [row] = await w.rows();
    await w.t.mutation(internal.commits.applyCommitFiles, { commit_id: row._id, files: FILES, additions: 1, deletions: 0 });
    await w.push();
    expect((await w.rows())[0].files![0].patch).toBe("+team diff");
  });

  test("a push links only a session of someone on the team, whoever's transcript named the sha", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const message = await (ctx.db as any).insert("messages", { conversation_id: w.ids.other.session, role: "assistant", content: "", timestamp: 1 });
      await (ctx.db as any).insert("file_changes", { conversation_id: w.ids.other.session, message_id: message, tool_use_id: "t", tool_name: "Bash", change_type: "commit", file_path: "", commit_hash: SHA.slice(0, 7), timestamp: 1 });
    });
    await w.push();
    expect((await w.rows())[0].conversation_id).toBeUndefined();
  });
});
