// Pushes of a linked task follow the task's workspace (issue-sync.md S5): while
// it is filed elsewhere its edits are held, an inbound event leaves the held
// fields alone, and they go once when it is back. The task is moved by the real
// mutation (its session is made private and shared again), edited by the real
// mutations and pushed by the real actions against a faked provider.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { hashToken } from "./apiTokens";
import { encryptRefreshToken } from "./googleOAuth";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { COLUMNS, TOKEN as KANEO_TOKEN, fakeKaneo, task as kaneoTask } from "./lib/issueProviders/kaneo.testkit";
import { normalizeKaneoTask, type KaneoContext } from "./lib/issueProviders/kaneoMapping";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";

setDefaultTimeout(30_000);

const TOKEN = "issue-held-fields-test-token";
const ENV = { CONNECTION_SECRETS_KEY: "test-connection-secrets-key", LINEAR_OAUTH_CLIENT_ID: "client", LINEAR_OAUTH_CLIENT_SECRET: "test-client-secret" };
const NOW = Date.now();
const PROVIDERS = ["linear", "github", "kaneo"] as const;
type Provider = (typeof PROVIDERS)[number];
const SOURCES = {
  linear: { kind: "linear_team", external_id: "team_abc" },
  github: { kind: "github_repo", external_id: "acme/widgets" },
  kaneo: { kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1" },
};
const LINKS = {
  linear: { id: "i_1", team_id: "team_abc" },
  github: { id: "i_1", repo: "acme/widgets", number: 7 },
  kaneo: { id: "task_1", project_id: "proj_k1" },
};
const START = { title: "First", description: "Words", status: "open", priority: "medium" };
const KANEO: KaneoContext = { projectId: "proj_k1", projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, memberEmails: new Map() };

const realFetch = globalThis.fetch;
let hostN = 0;
beforeEach(() => void Object.assign(process.env, ENV));
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const key of Object.keys(ENV)) delete process.env[key];
});

/** The issue as the provider holds it now, as a webhook or a pull reads it. */
function issueOf(provider: Provider, over: Record<string, any> = {}): any {
  const at = Date.now() + 60_000; // newer than any push so far
  const now = { ...START, ...over };
  if (provider === "kaneo") return normalizeKaneoTask(kaneoTask({ ...now, status: now.status === "done" ? "done" : "to-do" }), { ...KANEO, now: at });
  return { provider, identifier: "ISS-1", url: "https://example.dev/ISS-1", labels: [], ...LINKS[provider], ...now, remote_updated_at: at };
}

/** A provider that records every write it takes. `down` refuses them; `during` runs while one is in flight. */
function fakeProvider(host: string) {
  const state = { writes: [] as any[], comments: [] as string[], down: false, during: undefined as undefined | (() => Promise<void>) };
  const write = async (fields: any) => {
    if (state.down) return false;
    state.writes.push(fields);
    const during = state.during;
    state.during = undefined;
    await during?.();
    return true;
  };
  const kaneo = fakeKaneo((call) => {
    if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: [] };
    if (call.method === "PATCH" || call.method === "PUT") return state.down ? { status: 400, body: { message: "refused" } } : { body: kaneoTask() };
    if (call.method === "POST") return { body: { id: "c_1" } };
    return undefined;
  }, host);
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (url.hostname === "api.linear.app") {
      if (body.query.includes("mutation UpdateIssue")) return (await write(body.variables.input)) ? answer({ data: { issueUpdate: { success: true, issue: {} } } }) : answer({}, 400);
      if (body.query.includes("commentCreate")) { state.comments.push(JSON.stringify(body.variables)); return answer({ data: { commentCreate: { success: true, comment: { id: "c_1", url: "u" } } } }); }
      return answer({ data: { workflowStates: { nodes: [{ id: "s_done", name: "Done", type: "completed", position: 1 }] }, team: { states: { nodes: [{ id: "s_done", name: "Done", type: "completed", position: 1 }] } } } });
    }
    if (url.hostname === "api.github.com") {
      if (init.method === "PATCH") return (await write(body)) ? answer({}) : answer({}, 400);
      if (url.pathname.endsWith("/comments")) { state.comments.push(body.body); return answer({ node_id: "c_1", html_url: "u" }); }
    }
    if (url.hostname === host) {
      if (url.pathname.includes("/comment") && init.method === "POST") state.comments.push(JSON.stringify(body));
      else if (init.method === "PATCH" || init.method === "PUT") await write(body);
    }
    return await kaneo.fetch(input, init);
  }) as typeof fetch;
  return state;
}

/** A task of a team session, linked to an issue through the team's source (or with none), and a provider to push to. */
async function world(provider: Provider, opts: { source?: boolean; connection?: "team" | "personal" | "other" | "none" } = {}) {
  const { source = true, connection = "team" } = opts;
  const host = `kaneo-held-${++hostN}.example.com`;
  const sent = fakeProvider(host);
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const other = await ctx.db.insert("teams", { name: "Other", created_at: NOW, invite_code: "other" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "t", created_at: NOW, last_used_at: NOW } as any);
    for (const team_id of [team, other]) await ctx.db.insert("team_memberships", { user_id: user, team_id, role: "admin", joined_at: 1, visibility: "full" } as any);
    const filed = { team_id: team, workspace: `team:${team}` };
    const project = await ctx.db.insert("projects", { user_id: user, ...filed, short_id: "pj-1", title: "Widgets", status: "active", created_at: NOW, updated_at: NOW } as any);
    const source_id = source ? await ctx.db.insert("issue_sync_sources", {
      provider, ...SOURCES[provider], name: "Widgets", project_id: project, user_id: user, ...filed,
      status: "active", auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any) : undefined;
    const scope = connection === "personal" ? { scope_user_id: user } : { team_id: connection === "other" ? other : team };
    if (connection !== "none" && provider === "github") {
      await ctx.db.insert("github_app_installations", {
        ...scope, installation_id: 1, account_login: "acme", account_type: connection === "personal" ? "User" : "Organization", account_id: 1,
        repository_selection: "all", ...(connection === "personal" ? {} : { installed_by_user_id: user }), created_at: NOW, updated_at: NOW,
      } as any);
      await ctx.db.insert("github_installation_tokens", { installation_id: 1, token: "installation-token", expires_at: NOW + 3_600_000 } as any);
    } else if (connection !== "none") {
      await ctx.db.insert("app_installations", {
        provider, ...scope, connected_by: user, granted_scopes: [], created_at: NOW, updated_at: NOW,
        ...(provider === "linear"
          ? { access_token_enc: await encryptRefreshToken("linear-token", ENV.LINEAR_OAUTH_CLIENT_SECRET) }
          : {
            access_token_enc: await encryptConnectionSecret(KANEO_TOKEN, ENV.CONNECTION_SECRETS_KEY),
            endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ base_url: `https://${host}`, headers: {} }), ENV.CONNECTION_SECRETS_KEY),
            endpoint_has: { base_url: true, headers: true }, config: {},
          }),
      } as any);
    }
    await ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: "sess-1", started_at: NOW, updated_at: NOW,
      message_count: 3, is_private: false, team_visibility: "full", status: "active",
    } as any);
    return { team, other, user, project, source_id };
  });
  const { id, short_id } = (await t.mutation(api.tasks.create, {
    api_token: TOKEN, workspace: "team", team_id: ids.team, project_id: ids.project, conversation_id: "sess-1", ...START,
  } as any)) as { id: Id<"tasks">; short_id: string };
  const { seen } = issueOf(provider);
  await t.run((ctx) => ctx.db.patch(id, { external: {
    provider, identifier: "ISS-1", url: "https://example.dev/ISS-1", ...LINKS[provider], source_id: ids.source_id, seen, remote_updated_at: NOW, synced_at: NOW,
  } } as any));

  const row = async () => (await t.run((ctx) => ctx.db.get(id))) as any;
  /** Every job due now, and what those schedule in turn. */
  const settle = async () => {
    const due = async () => (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect()))
      .some((f) => f.scheduledTime <= f._creationTime + 1_000 && (f.state.kind === "pending" || f.state.kind === "inProgress"));
    for (const end = performance.now() + 15_000; await due(); ) {
      if (performance.now() > end) throw new Error("timed out waiting for the scheduled jobs");
      await t.finishInProgressScheduledFunctions();
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  const settled = <A extends unknown[]>(run: (...args: A) => Promise<unknown>) => async (...args: A) => { await run(...args); await settle(); };
  const move = (is_private: boolean) => t.mutation(api.conversations.setPrivacyBySessionId, { session_id: "sess-1", is_private, api_token: TOKEN } as any);
  await settle();
  return {
    t, ids, id, row, settle, sent,
    leave: settled(() => move(true)),
    back: settled(() => move(false)),
    moveNow: move,
    edit: settled((fields: Record<string, unknown>) => t.mutation(api.tasks.update, { api_token: TOKEN, short_id, ...fields } as any)),
    comment: settled((text: string) => t.mutation(api.tasks.addComment, { api_token: TOKEN, short_id, text } as any)),
    inbound: settled((over: Record<string, any>) => t.mutation(internal.issueSync.applyRemote, { source_id: ids.source_id, issue: issueOf(provider, over) } as any)),
    push: (fields: string[]) => t.action(internal.issueSync.pushTask, { task_id: id, fields }),
    /** What a push of the task and of a comment on it may read. */
    reads: async () => {
      const comment_id = await t.run((ctx) => ctx.db.insert("task_comments", { task_id: id, author: "Ana", text: "Hi", comment_type: "note", created_at: NOW } as any));
      return {
        task: (await t.query(internal.issueSync.taskPushContext, { task_id: id })) as any,
        comment: (await t.query(internal.issueSync.commentPushContext, { comment_id })) as any,
      };
    },
    file: (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.patch(id, fields as any)),
  };
}

describe.each([...PROVIDERS])("a linked %s task", (provider) => {
  test("holds its edits while filed elsewhere, keeps them through an inbound edit, and sends them once when it is back", async () => {
    const w = await world(provider);
    await w.edit({ title: "Second" });
    await w.comment("Before");
    expect(w.sent.writes).toHaveLength(1);
    expect(w.sent.writes[0]).toMatchObject({ title: "Second" });
    expect(w.sent.comments).toHaveLength(1);

    await w.leave();
    expect((await w.row()).workspace).toBe(`user:${w.ids.user}`);
    await w.edit({ title: "Third" });
    await w.edit({ title: "Fourth" });
    await w.comment("Away");
    expect(w.sent.writes).toHaveLength(1);
    expect(w.sent.comments).toHaveLength(1);
    expect((await w.row()).external.held_fields).toEqual(["title"]);

    // The team keeps working on the issue: what was not edited here follows it.
    await w.inbound({ title: "Theirs", description: "More words" });
    expect(await w.row()).toMatchObject({ title: "Fourth", description: "More words", external: { held_fields: ["title"] } });

    await w.back();
    expect((await w.row()).workspace).toBe(`team:${w.ids.team}`);
    expect(w.sent.writes).toHaveLength(2);
    expect(w.sent.writes[1]).toMatchObject({ title: "Fourth" });
    expect(w.sent.comments).toHaveLength(1);
    const { external } = await w.row();
    expect(external.held_fields).toBeUndefined();
    expect(external.push_lease).toBeUndefined();

    await w.inbound({ title: "Theirs again", description: "More words" });
    expect((await w.row()).title).toBe("Theirs again");
  });

  test("closed while filed elsewhere stays closed, and closes the issue when it is back", async () => {
    const w = await world(provider);
    await w.leave();
    await w.edit({ status: "done" });
    await w.inbound({ priority: "high" });
    expect((await w.row()).status).toBe("done");
    expect(w.sent.writes).toEqual([]);
    await w.back();
    expect(w.sent.writes).toHaveLength(1);
    expect((await w.row()).external.held_fields).toBeUndefined();
  });

  test("keeps what a refused send held, and the next edit carries it", async () => {
    const w = await world(provider);
    await w.leave();
    await w.edit({ title: "Second" });
    w.sent.down = true;
    await w.back();
    expect((await w.row()).external).toMatchObject({ held_fields: ["title"] });
    expect((await w.row()).external.last_error).toBeTruthy();
    w.sent.down = false;
    await w.edit({ description: "More words" });
    expect((await w.row()).external.held_fields).toBeUndefined();
    const sent = Object.assign({}, ...w.sent.writes.filter((write) => write.title !== "First"));
    expect(sent.title).toBe("Second");
  });

  test("with a source is read only in the source's own workspace", async () => {
    const w = await world(provider);
    expect(await w.reads()).toMatchObject({ task: { title: "First" }, comment: { text: "Hi" } });
    for (const workspace of [`user:${w.ids.user}`, `team:${w.ids.other}`, "restricted:x", undefined]) {
      await w.file({ workspace });
      const { task, comment } = await w.reads();
      expect(Object.keys(task).sort()).toEqual(["external", "held"]);
      expect(comment).toBeNull();
    }
  });

  test("with no source is read only in the workspace of the connection that would send it", async () => {
    const readable = async (connection: "team" | "personal" | "other" | "none") => {
      const w = await world(provider, { source: false, connection });
      const out: Record<string, boolean> = {};
      for (const [name, fields] of Object.entries({
        team: { workspace: `team:${w.ids.team}`, team_id: w.ids.team },
        personal: { workspace: `user:${w.ids.user}`, team_id: undefined },
        personalRoutedToTeam: { workspace: `user:${w.ids.user}`, team_id: w.ids.team },
        unknown: { workspace: undefined, team_id: w.ids.team },
      })) {
        await w.file(fields);
        const { task, comment } = await w.reads();
        expect(!!comment).toBe(!task.held);
        out[name] = !task.held;
      }
      return out;
    };
    expect(await readable("team")).toEqual({ team: true, personal: false, personalRoutedToTeam: false, unknown: false });
    // Only a person's own connection could send it: a team task stays here.
    expect(await readable("personal")).toEqual({ team: false, personal: true, personalRoutedToTeam: true, unknown: false });
    expect(await readable("other")).toEqual({ team: false, personal: false, personalRoutedToTeam: false, unknown: false });
    expect(await readable("none")).toEqual({ team: false, personal: false, personalRoutedToTeam: false, unknown: false });
  });

  test("edited with no source and no connection of its own holds the edit", async () => {
    const w = await world(provider, { source: false, connection: "other" });
    await w.edit({ title: "Second" });
    expect(w.sent.writes).toEqual([]);
    expect((await w.row()).external.held_fields).toEqual(["title"]);
  });

  test("that leaves again while its send is in flight keeps the field held", async () => {
    const w = await world(provider);
    await w.leave();
    await w.edit({ title: "Second" });
    w.sent.during = async () => { await w.moveNow(true); };
    await w.back();
    expect(w.sent.writes.length).toBeGreaterThan(0);
    expect((await w.row()).external.held_fields).toEqual(["title"]);
  });
});

test("a hold asked for as the task comes back is a push instead", async () => {
  const w = await world("linear");
  await w.edit({ title: "Second" });
  await w.t.mutation(internal.issuePush.hold, { task_id: w.id, fields: ["title"] });
  await w.settle();
  expect((await w.row()).external.held_fields).toBeUndefined();
  expect(w.sent.writes).toHaveLength(2);
});

test("a held field the provider does not have is let go when the task is back", async () => {
  const w = await world("github");
  await w.leave();
  await w.edit({ priority: "high" });
  expect((await w.row()).external.held_fields).toEqual(["priority"]);
  await w.back();
  expect(w.sent.writes).toEqual([]);
  expect((await w.row()).external.held_fields).toBeUndefined();
});

test("a parent set while the task is filed elsewhere is not taken off by an inbound event", async () => {
  const w = await world("linear");
  await w.leave();
  const parent = (await w.t.mutation(api.tasks.create, { api_token: TOKEN, title: "Parent", workspace: "personal" } as any)) as { id: Id<"tasks">; short_id: string };
  await w.edit({ parent: parent.short_id });
  expect((await w.row()).external.held_fields).toEqual(["parent_id"]);
  await w.inbound({ description: "More words" });
  expect(await w.row()).toMatchObject({ parent_id: parent.id, description: "More words" });
});
