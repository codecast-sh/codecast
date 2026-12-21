// A `cast browser`/`cast computer` command that needs a person's setup prints
// a marker line; ingest stamps it on the conversation (tool_blocker), and the
// inbox files every Needs You session open on the same machine's setup under
// one card. The stamp stays open until the session's next turn opens, from
// a person or a machine (four sessions, one Chrome extension, 2026-11-28).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { AGENT_SETUP_CONTINUE_MESSAGE, agentSetupLines, openToolBlocker } from "@codecast/shared/contracts";

setDefaultTimeout(120_000);

const FAILED = ["error: the cast bridge extension is not connected", ...agentSetupLines("browser")].join("\n");

async function setup() {
  const t = convexTest(schema, allModules);
  const { user, conversation } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@line.dev" } as any);
    const conversation = await ctx.db.insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), owner_device_id: "laptop",
      started_at: 1, updated_at: 1, message_count: 0, status: "active", skip_title_generation: true,
    } as any);
    return { user, conversation };
  });
  const as = t.withIdentity({ subject: `${user}|session` });
  const row = () => t.run(async (ctx) => ctx.db.get(conversation as Id<"conversations">));
  return { as, conversation, row };
}

describe("ingest stamps the setup a session hit", () => {
  test("one message at a time, open until the next turn opens (the Continue press)", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: "check the page", timestamp: 1_000 });
    await as.mutation(api.messages.addMessage, {
      conversation_id: conversation, role: "user", timestamp: 2_000,
      tool_results: [{ tool_use_id: "t1", content: FAILED, is_error: true }],
    } as any);
    expect((await row())?.tool_blocker).toEqual({ tool: "browser", at: 2_000 });
    expect(openToolBlocker((await row())!)).toBe("browser");

    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: AGENT_SETUP_CONTINUE_MESSAGE.browser, timestamp: 3_000 });
    expect(openToolBlocker((await row())!)).toBeNull();
  });

  test("the agent's own later tool calls leave it open; a lead's message closes it", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessage, { conversation_id: conversation, role: "user", content: "check the page", timestamp: 1_000 });
    await as.mutation(api.messages.addMessage, {
      conversation_id: conversation, role: "user", timestamp: 2_000,
      tool_results: [{ tool_use_id: "t1", content: FAILED, is_error: true }],
    } as any);
    // Its `cast state --status blocked` comes back as an ordinary tool result.
    await as.mutation(api.messages.addMessage, {
      conversation_id: conversation, role: "user", timestamp: 2_500,
      tool_results: [{ tool_use_id: "t2", content: "ok pinned the state" }],
    } as any);
    expect(openToolBlocker((await row())!)).toBe("browser");

    await as.mutation(api.messages.addMessage, {
      conversation_id: conversation, role: "user", timestamp: 4_000,
      content: '<session-message from="jx7lead1">The extension is back; carry on.</session-message>',
    });
    expect(openToolBlocker((await row())!)).toBeNull();
  });

  test("in a synced batch", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessages, {
      conversation_id: conversation,
      messages: [
        { role: "user", content: "check the page", timestamp: 1_000 },
        { role: "assistant", content: "", timestamp: 1_500, tool_calls: [{ id: "t1", name: "Bash", input: "{\"command\":\"cast browser open https://x.dev\"}" }] },
        { role: "user", content: "", timestamp: 2_000, tool_results: [{ tool_use_id: "t1", content: FAILED, is_error: true }] },
      ],
    } as any);
    expect((await row())?.tool_blocker).toEqual({ tool: "browser", at: 2_000 });
  });

  test("an ordinary tool result stamps nothing", async () => {
    const { as, conversation, row } = await setup();
    await as.mutation(api.messages.addMessage, {
      conversation_id: conversation, role: "user", timestamp: 2_000,
      tool_results: [{ tool_use_id: "t1", content: "✓ connected to the human's Chrome through the extension" }],
    } as any);
    expect((await row())?.tool_blocker).toBeUndefined();
  });
});
