// A model filled in from the person's synced default (users.default_models) is
// marked as one on every command that carries it, so a machine whose Codex runs
// on another provider can keep its own configured model (cli codexDefaultModel.ts).
// A model somebody named is never marked. ct-116151.

import { describe, expect, test } from "bun:test";
import { hashToken } from "@platform/auth/convex";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const PATH = "/Users/me/app";
const DEFAULT = "gpt-6.3-astra";
const TOKEN = "s".repeat(64);

async function setup(create: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "U", default_models: { codex: DEFAULT } });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: Date.now(), last_used_at: Date.now() });
    await ctx.db.insert("devices", {
      user_id: user, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: Date.now(), local_project_roots: [PATH],
    });
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  const created = await authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: "stub-1", project_path: PATH, git_root: PATH, target_device_id: "laptop", agent_type: "codex", ...create }],
  }) as any;
  const id = (created?.conversation_id ?? created) as any;
  const row = () => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const patch = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.patch(id, fields as any));
  /** The newest command of one kind, as the daemon parses it. */
  const sent = (command: string) => t.run(async (ctx) => {
    const rows = (await ctx.db.query("daemon_commands").collect()).filter((c) => c.command === command);
    return JSON.parse(rows.at(-1)!.args!);
  });
  const reconfigure = (args: Record<string, unknown>) => authed.mutation(api.conversations.reconfigureSession, { conversation_id: id, ...args } as any);
  const change = (args: Record<string, unknown>) => authed.mutation(api.conversations.switchSessionAgent, { conversation_id: id, ...args } as any);
  const exported = async () => (await t.query(api.conversations.exportConversationMessagesPage, { api_token: TOKEN, conversation_id: id }) as any).conversation;
  return { exported, row, patch, sent, reconfigure, change };
}

describe("a model filled in from the synced default", () => {
  test("is marked on the start command", async () => {
    const s = await setup();
    expect(await s.sent("start_session")).toMatchObject({ model: DEFAULT, model_default: true });
    expect(await s.row()).toMatchObject({ model: DEFAULT, model_from_default: DEFAULT });
  });

  test("an explicit model is not, even when it equals the default", async () => {
    const s = await setup({ model: DEFAULT });
    const start = await s.sent("start_session");
    expect(start.model).toBe(DEFAULT);
    expect(start.model_default).toBeUndefined();
  });

  test("stays marked when a blank session restarts for another reason", async () => {
    const s = await setup();
    await s.reconfigure({ effort: "high" });
    expect(await s.sent("start_session")).toMatchObject({ model: DEFAULT, model_default: true, effort: "high" });
  });

  test("picking a model by hand on a blank session clears the mark", async () => {
    const s = await setup();
    await s.reconfigure({ model: DEFAULT });
    const start = await s.sent("start_session");
    expect(start.model).toBe(DEFAULT);
    expect(start.model_default).toBeUndefined();
    await s.reconfigure({ effort: "high" });
    expect((await s.sent("start_session")).model_default).toBeUndefined();
  });

  test("stays marked when an effort change rebuilds a session with history", async () => {
    const s = await setup();
    await s.patch({ message_count: 2 });
    await s.change({ effort: "high" });
    expect(await s.sent("resume_session")).toMatchObject({ model: DEFAULT, model_default: true, effort: "high" });
  });

  test("a model picked by hand replaces the default on a rebuild already queued", async () => {
    const s = await setup();
    await s.patch({ message_count: 2 });
    await s.change({ effort: "high" });
    await s.change({ model: DEFAULT });
    const resume = await s.sent("resume_session");
    expect(resume.model).toBe(DEFAULT);
    expect(resume.model_default).toBeUndefined();
  });

  test("the model the agent reported is not a default", async () => {
    const s = await setup();
    await s.patch({ message_count: 2, model: "openai.gpt-6-astra" });
    await s.change({ effort: "high" });
    const resume = await s.sent("resume_session");
    expect(resume.model).toBe("openai.gpt-6-astra");
    expect(resume.model_default).toBeUndefined();
  });

  test("the export a daemon recovers a blank session from says so too", async () => {
    expect(await (await setup()).exported()).toMatchObject({ model: DEFAULT, model_default: true });
    expect((await (await setup({ model: DEFAULT })).exported()).model_default).toBeUndefined();
  });
});
