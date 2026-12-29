// A Kaneo delivery about a due date reads the task again and keeps the date in the tracker's own fields
// (issue-sync.md S14). What a delivery does otherwise is in kaneoWebhooks.test.ts.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { COLUMNS, CONN, TOKEN, fakeKaneo, task } from "./lib/issueProviders/kaneo.testkit";

const KEY = "test-connection-secrets-key";
const NOW = Date.parse("2026-10-13T12:00:00Z");
const realFetch = globalThis.fetch;

beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; });
afterEach(() => {
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

/** A team project synced with one Kaneo project. */
async function world() {
  const t = convexTest(schema, allModules);
  const source = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const row = { user_id: user, team_id: team, workspace: `team:${team}`, status: "active" };
    const project = await ctx.db.insert("projects", { ...row, short_id: "pj-1", title: "Kanban" } as any);
    await ctx.db.insert("app_installations", {
      provider: "kaneo", team_id: team, connected_by: user, access_token_enc: await encryptConnectionSecret(TOKEN, KEY),
      endpoint_enc: await encryptConnectionSecret(serializeEndpoint(CONN.endpoint!), KEY), endpoint_has: { base_url: true, headers: true },
      config: {}, granted_scopes: [], created_at: NOW, updated_at: NOW,
    } as any);
    return await ctx.db.insert("issue_sync_sources", {
      ...row, provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Kanban", project_id: project,
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any);
  });
  // The clock moves on after each delivery, past the window that makes a burst of them one read.
  const deliver = async (event: string) => {
    const out = await t.action((internal as any).kaneoWebhooks.onKaneoDelivery, { source_id: source, event, task_id: "task_1" });
    setSystemTime(Date.now() + 10_000);
    return out;
  };
  return { t, deliver };
}

/** Kaneo holding this one task. */
function kaneo(opts: { task: any }) {
  globalThis.fetch = fakeKaneo((call) => {
    if (call.path === "/api/task/task_1") return { body: opts.task };
    if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: [] };
    return undefined;
  }).fetch;
}

describe("the fields a task has that ours does not (S14)", () => {
  test("a due date change reads the task and keeps the new date, clearing it clears the field", async () => {
    const w = await world();
    const held = () => w.t.run(async (ctx) => (await ctx.db.query("task_tracker_fields").collect()).map((r: any) => r.fields.map((f: any) => [f.key, f.date])));
    kaneo({ task: task({ dueDate: "2026-12-24T00:00:00.000Z" }) });
    await w.deliver("task.created");
    expect(await held()).toEqual([[["due_date", "2026-12-24T00:00:00.000Z"]]]);
    for (const [dueDate, want] of [["2026-12-31T00:00:00.000Z", [["due_date", "2026-12-31T00:00:00.000Z"]]], [null, []]] as const) {
      kaneo({ task: task({ dueDate }) });
      expect(await w.deliver("task.due_date_changed")).toEqual({ applied: true });
      expect(await held()).toEqual([want]);
    }
  });
});
