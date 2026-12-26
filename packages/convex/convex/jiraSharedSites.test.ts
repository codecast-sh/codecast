// What happens when sites and teams share a Jira address: scoped-token gateway addresses that differ only by path, two teams
// syncing different projects of one site, a pull that cannot check a held chunk, and a team that names a site it is not
// connected to (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { bareId, browseBase, normalizeJiraComment, normalizeJiraIssue, scopedId, siteKey } from "./lib/issueProviders/jiraMapping";
import { jiraAdapter } from "./lib/issueProviders/jira";
import { CONN, EMAIL, TOKEN, adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { settle, tracked } from "./jira.settle.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const realFetch = globalThis.fetch;
const ACME = "https://acme.atlassian.net";
const refs = () => (internal as any).kaneoWebhooks;
const jt = (ms: number) => new Date(ms).toISOString().replace("Z", "+0000");
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await settle();
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

async function world() {
  const t = tracked(convexTest(schema, allModules));
  /** A team on the site at `base`, with a source for `project` of it. */
  const mk = async (name: string, base: string, project = "10000") => await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name, created_at: NOW, invite_code: name });
    const user = await ctx.db.insert("users", { name, email: `${name}-${EMAIL}`, active_team_id: team });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" });
    const proj = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: `pj-${name}`, title: name, status: "active" });
    await ctx.db.insert("app_installations", {
      provider: "jira", team_id: team, connected_by: user, access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
      endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ ...CONN.endpoint!, base_url: base }), KEY),
      endpoint_has: { base_url: true, headers: true }, config: { email: EMAIL }, granted_scopes: [], created_at: NOW, updated_at: NOW,
    });
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "jira", kind: "jira_project", external_id: scopedId(siteKey(base), project), external_key: "ENG", name, project_id: proj, user_id: user,
      team_id: team, workspace: `team:${team}`, status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    });
    return { team, user, project: proj, source };
  });
  const tasks = async () => await t.run(async (ctx: any) => (await ctx.db.query("tasks").collect()) as any[]);
  const comments = async () => await t.run(async (ctx: any) => (await ctx.db.query("task_comments").collect()) as any[]);
  const src = async (id: any) => await t.run(async (ctx: any) => (await ctx.db.get(id)) as any);
  const apply = (source: any, raw: any, cs: any[] = [], base = ACME) => {
    const i = normalizeJiraIssue(raw, { now: Date.now(), site: base });
    return t.mutation(internal.issueSync.applyRemote, { source_id: source, issue: i, comments: cs.map((c) => normalizeJiraComment(c, i.id, { now: Date.now() })) } as any);
  };
  return { t, mk, tasks, comments, src, apply };
}

describe("a site address with a path (a scoped token goes through the gateway)", () => {
  test("the key is the host and the path, so two cloud ids are two sites", () => {
    const a = siteKey("https://api.atlassian.com/ex/jira/aaaa-1111");
    const b = siteKey("https://api.atlassian.com/ex/jira/bbbb-2222");
    expect(a).toBe("api.atlassian.com/ex/jira/aaaa-1111");
    expect(a).not.toBe(b);
    expect(siteKey("https://API.Atlassian.com./ex/jira/aaaa-1111/")).toBe(a);
    expect(siteKey("https://jira.corp.example:8443/jira/")).toBe("jira.corp.example:8443/jira");
    expect(siteKey("https://acme.atlassian.net")).toBe("acme.atlassian.net");
    // An id of one gateway site is no id of the other, though both are on one host.
    expect(() => bareId(b, scopedId(a, "10001"))).toThrow("another site");
    expect(bareId(a, scopedId(a, "10001"))).toBe("10001");
    // An id still splits at its last colon, whatever the site holds.
    expect(scopedId(a, 10001)).toBe("api.atlassian.com/ex/jira/aaaa-1111:10001");
  });

  test("a browse link is made only for an address with no path, since a gateway address has no /browse of its own", () => {
    expect(browseBase("https://acme.atlassian.net/")).toBe("https://acme.atlassian.net");
    expect(browseBase("https://api.atlassian.com/ex/jira/aaaa-1111")).toBe("");
    const raw = issue({}, {}, "api.atlassian.com");
    expect(normalizeJiraIssue(raw, { now: NOW, site: "https://api.atlassian.com/ex/jira/aaaa-1111" }).url).toBe("");
    expect(normalizeJiraIssue(raw, { now: NOW, site: ACME }).url).toBe("https://acme.atlassian.net/browse/ENG-7");
  });

  test("two cloud ids with the same issue ids file their own tasks, and each source asks its own gateway path", async () => {
    const w = await world();
    const A = "https://api.atlassian.com/ex/jira/aaaa-1111";
    const B = "https://api.atlassian.com/ex/jira/bbbb-2222";
    const a = await w.mk("alpha", A);
    const b = await w.mk("beta", B);
    const fake = fakeJira((c) => {
      // The gateway answers under the cloud id's path, so `alive` (which knows the plain path) does not fit.
      if (c.method === "GET" && c.path.endsWith("/rest/api/3/myself")) return { body: { accountId: "acc-me", displayName: "Ana" } };
      if (!c.path.endsWith("/search/jql")) return undefined;
      if (String(c.body.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
      return { body: { issues: [issue({}, { summary: c.path.includes("aaaa-1111") ? "Alpha secret" : "Beta secret" })], isLast: true } };
    }, ["api.atlassian.com"]);
    globalThis.fetch = fake.fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    const rows = await w.tasks();
    expect(rows.map((r) => [r.title, r.team_id, r.external.id]).sort()).toEqual([
      ["Alpha secret", a.team, scopedId(siteKey(A), "10001")],
      ["Beta secret", b.team, scopedId(siteKey(B), "10001")],
    ].sort());
    const pulls = fake.calls.filter((c) => c.path.endsWith("/search/jql") && String(c.body.jql).startsWith("project ="));
    expect(pulls.map((c) => c.path.split("/rest/")[0]).sort()).toEqual(["/ex/jira/aaaa-1111", "/ex/jira/bbbb-2222"]);
  });
});

describe("two teams on one site", () => {
  /** Team alpha syncs project 10000 and holds issue 10001. It is then moved to project 20000, which team beta syncs. */
  async function moved() {
    const w = await world();
    const a = await w.mk("alpha", ACME, "10000");
    const b = await w.mk("beta", ACME, "20000");
    await w.apply(a.source, issue({}, { summary: "Alpha item" }));
    const raw = issue({ key: "SEC-1" }, { summary: "Beta private", description: adf("beta only"), project: { id: "20000", key: "SEC" }, updated: jt(NOW), comment: { comments: [{ id: "9001", body: adf("beta comment"), created: jt(NOW) }], total: 1 } });
    globalThis.fetch = fakeJira(alive((c) => {
      if (c.path.endsWith("/search/jql")) {
        const jql = String(c.body.jql);
        return { body: { issues: jql.startsWith("project = 20000") || jql.includes("project != 10000") ? [raw] : [], isLast: true } };
      }
      return c.path.endsWith("/10001") ? { body: raw } : undefined;
    })).fetch;
    return { w, a, b, raw };
  }

  test("an issue moved into the other team's project is imported by that team as its own task, and the first team's task is never written to", async () => {
    const { w, a, b } = await moved();
    await w.t.action(internal.issueSync.reconcileSources, {});
    const rows = await w.tasks();
    expect(rows).toHaveLength(2);
    const mine = rows.find((r) => r.team_id === a.team)!;
    const theirs = rows.find((r) => r.team_id === b.team)!;
    // Beta reads what Jira holds into its own task, and nothing of it reaches alpha's.
    expect(theirs.title).toBe("Beta private");
    expect(theirs.description).toBe("beta only");
    expect(theirs.external.source_id).toBe(b.source);
    expect(mine.title).toBe("Alpha item");
    expect(mine.description).not.toContain("beta only");
    expect(mine.external.source_id).toBe(a.source);
    // The comment landed on beta's task, and only there.
    expect((await w.comments()).map((c) => [c.text, c.task_id])).toEqual([["beta comment", theirs._id]]);
    // Alpha's own check marks its task gone, and a second run of both changes nothing more.
    expect(mine.external.gone).toBe(true);
    setSystemTime(Date.now() + 60_000);
    await w.t.action(internal.issueSync.reconcileSources, {});
    const again = await w.tasks();
    expect(again).toHaveLength(2);
    expect(again.find((r) => r.team_id === a.team)!.title).toBe("Alpha item");
  });

  test("a delivery for the issue goes to the task of the workspace that holds it", async () => {
    const { w, a, b, raw } = await moved();
    await w.apply(b.source, raw);
    const held = await w.t.query(refs().heldJiraIssue, { source_id: b.source, issue_id: scopedId("acme.atlassian.net", "10001") });
    expect(held?.task_id).toBe((await w.tasks()).find((r) => r.team_id === b.team)!._id);
    const alphas = await w.t.query(refs().heldJiraIssue, { source_id: a.source, issue_id: scopedId("acme.atlassian.net", "10001") });
    expect(alphas?.task_id).toBe((await w.tasks()).find((r) => r.team_id === a.team)!._id);
  });

  test("a comment is told by its task as well as its id, so the other workspace's copy is not touched", async () => {
    const { w, a, b, raw } = await moved();
    const c = (text: string) => ({ id: "9001", body: adf(text), created: jt(NOW) });
    await w.apply(a.source, issue({}, { summary: "Alpha item" }), [c("alpha remark")]);
    await w.apply(b.source, raw, [c("beta remark")]);
    const rows = await w.comments();
    expect(rows.map((r) => r.text).sort()).toEqual(["alpha remark", "beta remark"]);
  });
});

describe("a comment posted to an issue that moved", () => {
  test("is refused, as a push of a field is, and nothing is sent", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    await w.apply(a.source, issue());
    // What the import scheduled runs before the fake Jira of this test is put in, not against it.
    await settle();
    const f = fakeJira(alive((c) => (c.method === "POST" && c.path.endsWith("/comment") ? { status: 201, body: { id: "9100" } } : c.path.endsWith("/10001") ? { body: issue({ key: "OPS-1" }, { project: { id: "20000" } }) } : undefined)));
    globalThis.fetch = f.fetch;
    const ext = (await w.tasks())[0].external;
    await expect(jiraAdapter.pushComment(CONN, ext, "words meant for our project")).rejects.toThrow("another Jira project");
    expect(f.calls.filter((x) => x.method === "POST")).toEqual([]);
  });
});

describe("a pull that checks the issues it holds", () => {
  const held = async (w: Awaited<ReturnType<typeof world>>, who: any) => {
    await w.apply(who.source, issue());
    await settle();
  };

  test("a chunk Jira answers 400 to (none of its ids is visible) costs the source neither its sync mark nor the pull's continuation", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    await held(w, a);
    globalThis.fetch = fakeJira(alive((c) => {
      if (!c.path.endsWith("/search/jql")) return undefined;
      if (String(c.body.jql).startsWith("id in")) return { status: 400, body: { errorMessages: ["An issue with id '10001' does not exist for field 'id'."] } };
      return { body: { issues: [], isLast: true } };
    })).fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    const s = await w.src(a.source);
    expect(s.last_error).toBeUndefined();
    expect(s.last_synced_at).toBeGreaterThan(0);
    // Nothing is marked gone on a check that failed, and the log says only how many were skipped.
    expect((await w.tasks())[0].external.gone).toBeUndefined();
    const said = log.mock.calls.map((x: any[]) => x.join(" ")).join("\n");
    expect(said).toContain("could not be checked (400)");
    expect(said).not.toContain("10001");
  });

  test("the check is made once the pull is whole, never between its pages", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    await held(w, a);
    const asked: string[] = [];
    let pages = 0;
    globalThis.fetch = fakeJira(alive((c) => {
      if (!c.path.endsWith("/search/jql")) return undefined;
      asked.push(String(c.body.jql));
      // A board that never ends: the pull stops at its page limit with a continuation to go on from.
      pages++;
      return { body: { issues: [], isLast: false, nextPageToken: `t${pages}` } };
    })).fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect(pages).toBeGreaterThan(0);
    expect(asked.some((j) => j.startsWith("id in"))).toBe(false);
  });

  test("past 1000 held issues every one is asked about, in turn", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 1001; i++) {
        await ctx.db.insert("tasks", {
          user_id: a.user, team_id: a.team, workspace: `team:${a.team}`, project_id: a.project, short_id: `ct-${i}`, title: `t${i}`, task_type: "task",
          status: "open", priority: "medium", source: "import", created_at: NOW + i, updated_at: NOW, attempt_count: 0, retry_count: 0, max_retries: 3,
          external: { provider: "jira", id: scopedId("acme.atlassian.net", String(20000 + i)), identifier: `ENG-${i}`, url: "", project_id: scopedId("acme.atlassian.net", "10000"), source_id: a.source, remote_updated_at: 1, synced_at: 1 },
        });
      }
    });
    const asked = new Set<string>();
    globalThis.fetch = fakeJira(alive((c) => {
      if (!c.path.endsWith("/search/jql")) return undefined;
      if (String(c.body.jql).startsWith("id in")) for (const id of /id in \(([\d,]+)\)/.exec(String(c.body.jql))![1].split(",")) if (Number(id) >= 20000) asked.add(id); // a continuation an earlier test left scheduled asks about its own ids
      return { body: { issues: [], isLast: true } };
    })).fetch;
    for (let i = 0; i < 2; i++) {
      setSystemTime(Date.now() + 60_000 * (i + 1));
      await w.t.action(internal.issueSync.reconcileSources, {});
    }
    expect((await w.src(a.source)).last_error).toBeUndefined();
    expect(asked.size).toBe(1001);
    // The last window was short, so the next pull starts from the first task again.
    expect((await w.src(a.source)).held_after).toBeUndefined();
    asked.clear();
    setSystemTime(Date.now() + 240_000);
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect(asked.has("20000")).toBe(true);
    expect((await w.src(a.source)).held_after).toBeGreaterThan(0);
  }, 60_000);
});

describe("a source for a site the team is not connected to", () => {
  test("is refused, so it cannot hold the project that the site's own team imports", async () => {
    const w = await world();
    const mallory = await w.mk("mallory", "https://mallory.atlassian.net");
    const victim = await w.mk("victim", "https://victim.atlassian.net", "77");
    const add = (who: any, external_id: string, project_id?: any) =>
      w.t.withIdentity({ subject: `${who.user}|s` }).mutation("issueSync:addSource" as any, { provider: "jira", kind: "jira_project", external_id, name: "x", team_id: who.team, project_id });
    await expect(add(mallory, "victim.atlassian.net:10000")).rejects.toThrow("no jira connection");
    // The site's own team still gets it, and a team gets the site it is connected to.
    expect((await add(victim, "victim.atlassian.net:10000")).existing).toBe(false);
    expect((await add(mallory, "mallory.atlassian.net:20000")).existing).toBe(false);
  });
});

describe("a comment that became restricted", () => {
  test("is taken off the task, and the task says its thread moved", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    const cm = (extra: any = {}) => ({ id: "9001", body: adf("was public"), created: jt(NOW), ...extra });
    await w.apply(a.source, issue(), [cm()]);
    const before = (await w.tasks())[0];
    setSystemTime(Date.now() + 5_000);
    await w.apply(a.source, issue(), [cm({ visibility: { type: "role", value: "Administrators" } })]);
    expect(await w.comments()).toEqual([]);
    const after = (await w.tasks())[0];
    expect(after.last_comment_at).toBeGreaterThan(before.last_comment_at ?? 0);
    expect(after.updated_at).toBeGreaterThanOrEqual(after.last_comment_at);
  });
});

describe("a task whose issue could not be read", () => {
  test("loses that note when the issue reads again, and keeps any other", async () => {
    const w = await world();
    const a = await w.mk("alpha", ACME);
    await w.apply(a.source, issue());
    const [task] = await w.tasks();
    const note = "ENG-7: Jira says this issue is not there for this account (404): the task was left as it is, check the account's access";
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: task._id, fields: [], error: note } as any);
    expect((await w.tasks())[0].external.last_error).toBe(note);
    await w.apply(a.source, issue({}, { summary: "Visible again", updated: jt(Date.now() + 1000) }));
    expect((await w.tasks())[0].external.last_error).toBeUndefined();
    // A note about a push is not this one: a good read leaves it.
    await w.t.mutation(internal.issueSync.stampPushed, { task_id: task._id, fields: [], error: "ENG-7: no transition leads to done" } as any);
    await w.apply(a.source, issue({}, { summary: "Visible once more", updated: jt(Date.now() + 2000) }));
    expect((await w.tasks())[0].external.last_error).toBe("ENG-7: no transition leads to done");
  });
});
