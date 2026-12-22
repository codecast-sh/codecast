// The author id reaches a row from every write that knows it. An older row (no id yet) next to a login someone else
// now owns would let the old owner's token be read through it, so each webhook that carries the pull request's author
// stores the login and the id together, and a listing does too even when the row is newer than the list. A write that
// has no id never splits a stored pair. Ana (id 100) renamed her account and a stranger (id 200) took "ana".
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { mapPull } from "./githubApi";
import { ingestPull } from "./lib/pullIngest";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const REPO = "acme/app";
// Built from pieces: no token-shaped literal in the repo.
const TOKEN = ["tok", "for", "test"].join("-");

const worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  }
});

/** `row` is what the pull request row says about its author. Ana's private session is linked to it. */
async function world(row: { login: string; id?: string }, rowFields: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com", github_username: "ana", github_id: "100", github_access_token: TOKEN } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, team_id: team, agent_type: "claude_code", started_at: 1, updated_at: 1, status: "active", short_id: "jx7s1", session_id: "s-1",
      title: "Ana private", message_count: 1, is_private: true,
    } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 555, repository: REPO, number: 12, title: "t", body: "", state: "open", head_ref: "fix-thing", base_ref: "main",
      author_github_username: row.login, ...(row.id ? { author_github_id: row.id } : {}), linked_session_ids: [conv], created_at: 1, updated_at: 100, ...rowFields,
    } as any);
    return { team, ana, conv, pr };
  });
  const event = (type: string, action: string, payload: any) =>
    t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${Math.random()}`, event_type: type, action, payload: JSON.stringify(payload), processed: false, created_at: 5,
    } as any));
  const author = () => t.run(async (ctx) => {
    const r: any = await ctx.db.get(ids.pr);
    return { login: r.author_github_username as string, id: r.author_github_id as string | undefined };
  });
  const token = () => t.query(internal.githubWebhooks.getAuthorTokenForPR, { pr_id: ids.pr });
  return { t, ...ids, event, author, token };
}
type World = Awaited<ReturnType<typeof world>>;

const user = (login: string, id: number) => ({ login, id });
const prPayload = (u: { login: string; id: number } | null, extra: Record<string, any> = {}) => ({
  id: 555, number: 12, title: "A change", body: "", draft: false, user: u,
  head: { sha: "abc", ref: "fix-thing" }, base: { sha: "def", ref: "main" },
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...extra,
});
const STRANGER = user("ana", 200);
const RENAMED = user("ana-now", 100);

// Each webhook below is one path that used to leave an old row without the id.
const PATHS: Array<{ name: string; run: (w: World, u: { login: string; id: number }) => Promise<unknown> }> = [
  {
    name: "edited",
    run: async (w, u) => w.t.mutation(internal.githubWebhooks.processPRMetaEvent, {
      event_id: await w.event("pull_request", "edited", { repository: { full_name: REPO }, sender: u, pull_request: prPayload(u) }),
    }),
  },
  {
    name: "closed",
    run: async (w, u) => w.t.mutation(internal.githubWebhooks.processPRClosedEvent, {
      event_id: await w.event("pull_request", "closed", { repository: { full_name: REPO }, sender: u, pull_request: prPayload(u, { merged: false, closed_at: "2026-01-02T00:00:00Z" }) }),
    }),
  },
  {
    name: "review",
    run: async (w, u) => w.t.mutation(internal.githubWebhooks.processReviewEvent, {
      event_id: await w.event("pull_request_review", "submitted", {
        repository: { full_name: REPO }, sender: u, pull_request: prPayload(u),
        review: { id: 9, state: "commented", body: "", user: { login: "rev", id: 5 }, submitted_at: "2026-01-02T00:00:00Z", commit_id: "abc", html_url: "u" },
      }),
    }),
  },
];

for (const path of PATHS) {
  describe(`${path.name} on a row without the id`, () => {
    test("the stranger's id is stored with the login, so the old owner's token is not read", async () => {
      const w = await world({ login: "ana" });
      expect(await w.token()).toBe(TOKEN); // by login alone the row still says Ana
      await path.run(w, STRANGER);
      expect(await w.author()).toEqual({ login: "ana", id: "200" });
      expect(await w.token()).toBeNull();
    });

    test("the renamed author's pair is stored and still finds their token", async () => {
      const w = await world({ login: "ana" });
      await path.run(w, RENAMED);
      expect(await w.author()).toEqual({ login: "ana-now", id: "100" });
      expect(await w.token()).toBe(TOKEN);
    });
  });
}

describe("synchronize on a row without the id", () => {
  test("the pair the action hands over is stored", async () => {
    const w = await world({ login: "ana" });
    await w.t.mutation(internal.githubWebhooks.applyPRSynchronize, { pr_id: w.pr, head_sha: "n1", author_github_username: "ana", author_github_id: "200" });
    expect(await w.author()).toEqual({ login: "ana", id: "200" });
    expect(await w.token()).toBeNull();
  });

  test("a login without an id is not stored on its own", async () => {
    const w = await world({ login: "ana" });
    await w.t.mutation(internal.githubWebhooks.applyPRSynchronize, { pr_id: w.pr, head_sha: "n1", author_github_username: "someone" });
    expect(await w.author()).toEqual({ login: "ana", id: undefined });
  });
});

describe("a row that already has an id", () => {
  test("a payload with another id replaces the login and the id together", async () => {
    const w = await world({ login: "ana", id: "100" });
    await PATHS[0].run(w, user("ana-two", 200));
    expect(await w.author()).toEqual({ login: "ana-two", id: "200" });
  });

  test("a payload without a user leaves the stored pair alone", async () => {
    const w = await world({ login: "ana", id: "100" });
    await w.t.mutation(internal.githubWebhooks.processPRMetaEvent, {
      event_id: await w.event("pull_request", "edited", { repository: { full_name: REPO }, pull_request: prPayload(null) }),
    });
    expect(await w.author()).toEqual({ login: "ana", id: "100" });
  });
});

/** What GitHub's list returns for one pull request, `user` as given. */
const rawPull = (u: { login: string; id: number } | null, extra: Record<string, any> = {}) => ({
  id: 555, number: 12, title: "A change", body: "", state: "closed", draft: false, user: u === null ? null : { ...u, avatar_url: "a" },
  head: { sha: "h", ref: "fix-thing" }, base: { sha: "b", ref: "main" }, requested_reviewers: [], labels: [], assignees: [],
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-03T00:00:00Z", closed_at: "2026-01-03T00:00:00Z", merged_at: null, html_url: "u", ...extra,
});

/** The backfill's own path: a raw GitHub pull through mapPull into ingestPull. */
function ingest(w: World, pull: any) {
  const ctx = {
    runMutation: (ref: any, args: any) => w.t.mutation(ref, args),
    runAction: async () => { throw new Error("no GitHub call expected"); },
    scheduler: { runAfter: async () => {} },
  };
  return ingestPull(ctx, { teamId: w.team, repository: REPO, pull: mapPull(pull), token: "t", withFiles: false });
}

describe("the list backfill from a raw GitHub pull", () => {
  const empty = async (w: World) => w.t.run(async (ctx) => { await ctx.db.delete(w.pr); });

  test("a new row stores the id from the pull's user", async () => {
    const w = await world({ login: "ana" });
    await empty(w);
    const { pr_id } = await ingest(w, rawPull(user("ana", 100)));
    const row: any = await w.t.run(async (ctx) => ctx.db.get(pr_id));
    expect([row.author_github_username, row.author_github_id]).toEqual(["ana", "100"]);
  });

  test("a pull with no user (a deleted account) stores no id and the placeholder login", async () => {
    const w = await world({ login: "ana" });
    await empty(w);
    const { pr_id } = await ingest(w, rawPull(null));
    const row: any = await w.t.run(async (ctx) => ctx.db.get(pr_id));
    expect([row.author_github_username, row.author_github_id]).toEqual(["unknown", undefined]);
  });

  test("a listing with no user keeps the stored login and id", async () => {
    const w = await world({ login: "ana", id: "100" }, { updated_at: 1 });
    await ingest(w, rawPull(null));
    expect(await w.author()).toEqual({ login: "ana", id: "100" });
  });

  test("a listing with no user on a row without an id writes the placeholder login, as before", async () => {
    const w = await world({ login: "ana" }, { updated_at: 1 });
    await ingest(w, rawPull(null));
    expect(await w.author()).toEqual({ login: "unknown", id: undefined });
  });

  test("a row newer than the list still gets the id it lacked, and nothing else moves", async () => {
    const w = await world({ login: "ana" }, { updated_at: Date.parse("2026-02-01T00:00:00Z") });
    await ingest(w, rawPull(STRANGER, { title: "older title" }));
    expect(await w.author()).toEqual({ login: "ana", id: "200" });
    expect(await w.token()).toBeNull();
    const row: any = await w.t.run(async (ctx) => ctx.db.get(w.pr));
    expect(row.title).toBe("t");
  });

  test("a row newer than the list keeps the id it has", async () => {
    const w = await world({ login: "ana", id: "100" }, { updated_at: Date.parse("2026-02-01T00:00:00Z") });
    await ingest(w, rawPull(user("ana", 200)));
    expect(await w.author()).toEqual({ login: "ana", id: "100" });
  });
});
