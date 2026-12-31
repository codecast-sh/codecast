// Reconfiguring a blank Antigravity session with a device-reported model
// (e.g. claude-opus-5-5 from `agy models`) and switching effort on a joined
// model+effort stamp without duplicating the effort suffix onto `--model`.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules as modules } from "./testModules.testkit";
import { launchModelKeyOf } from "./lib/startQueue";

describe("Antigravity session model reconfiguration and switching", () => {
  test("reconfigureSession accepts device-reported Antigravity models via findModelOption", async () => {
    const t = convexTest(schema, modules);
    const { userId, convId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { email: "alex@example.com", name: "Alex" } as any);
      const now = Date.now();
      const convId = await ctx.db.insert("conversations", {
        user_id: userId,
        workspace: `user:${userId}`,
        session_id: "pending-agy-1",
        agent_type: "antigravity",
        project_path: "/Users/alex/code/codecast",
        git_root: "/Users/alex/code/codecast",
        message_count: 0,
        created_at: now,
        updated_at: now,
      } as any);
      return { userId, convId };
    });

    const authed = t.withIdentity({ subject: userId });
    await authed.mutation(api.conversations.reconfigureSession, {
      conversation_id: convId,
      model: "claude-opus-5-5",
    });

    const updated = await t.run((ctx) => ctx.db.get(convId));
    expect(updated?.model).toBe("claude-opus-5-5");
  });

  test("switchSessionAgent strips a joined effort suffix from updated.model on an effort-only change", async () => {
    const t = convexTest(schema, modules);
    const { userId, convId } = await t.run(async (ctx) => {
      const userId = await ctx.db.insert("users", { email: "alex@example.com", name: "Alex" } as any);
      const now = Date.now();
      const convId = await ctx.db.insert("conversations", {
        user_id: userId,
        workspace: `user:${userId}`,
        session_id: "42733a6f-f5ef-48ca-9f08-d571bd62efdd",
        agent_type: "antigravity",
        model: "gemini-4-neon-high",
        project_path: "/Users/alex/code/codecast",
        git_root: "/Users/alex/code/codecast",
        message_count: 4,
        created_at: now,
        updated_at: now,
      } as any);
      return { userId, convId };
    });

    const authed = t.withIdentity({ subject: userId });
    await authed.mutation(api.conversations.switchSessionAgent, {
      conversation_id: convId,
      effort: "xhigh",
    });

    const commands = await t.run((ctx) => ctx.db.query("daemon_commands").collect());
    const resume = commands.find((c) => c.command === "resume_session");
    expect(resume).toBeDefined();
    const payload = JSON.parse(resume!.args ?? "{}");
    expect(payload.model).toBe("gemini-4-neon");
    expect(payload.effort).toBe("xhigh");
  });

  test("launchModelKeyOf unwraps joined stamps and accepts dynamic Antigravity models", () => {
    expect(launchModelKeyOf("antigravity", "gemini-4-neon-xhigh")).toBe("gemini-4-neon");
    expect(launchModelKeyOf("antigravity", "gemini-helium-xhigh")).toBe("gemini-helium");
    expect(launchModelKeyOf("antigravity", "gemini-pro-orchestrator-neon")).toBe("gemini-pro-orchestrator-neon");
    expect(launchModelKeyOf("antigravity", "claude-opus-5-5-high")).toBe("claude-opus-5-5");
    expect(launchModelKeyOf("antigravity", "claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(launchModelKeyOf("claude_code", "claude-opus")).toBe("opus");
  });

  test("users settings mutations accept Antigravity default models, permission modes, and default params", async () => {
    const t = convexTest(schema, modules);
    const userId = await t.run(async (ctx) =>
      ctx.db.insert("users", { email: "alex@example.com", name: "Alex" } as any),
    );
    const authed = t.withIdentity({ subject: `${userId}|session` });

    for (const model of ["gemini-4-neon", "gemini-helium", "gemini-pro-orchestrator-neon", "claude-opus-5-5"]) {
      await authed.mutation(api.users.updateDefaultModel, { agent: "antigravity", model });
      const u = await t.run((ctx) => ctx.db.get(userId));
      expect(u?.default_models?.antigravity).toBe(model);
    }

    await authed.mutation(api.users.updateAgentPermissionModes, { antigravity: "auto" });
    await authed.mutation(api.users.updateAgentDefaultParams, { agent: "antigravity", params: { sandbox: "", "add-dir": "/extra" } });
    const updated = await t.run((ctx) => ctx.db.get(userId));
    expect(updated?.agent_permission_modes?.antigravity).toBe("auto");
    expect(updated?.agent_default_params?.antigravity).toEqual({ sandbox: "", "add-dir": "/extra" });
  });
});
