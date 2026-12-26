import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { api } from "./_generated/api";
import schema from "./schema";
import { pickSendingMessage } from "./sessionThreads";
import { allModules } from "./testModules.testkit";

// The body a worker received, verbatim, as it appears inside the lead's
// SendMessage tool call.
const BODY = "Review task ct-49576 (browser bridge test helper overwrote the human's real extension pairing file) for plan pl-552.\n\nInspect with git diff in the worktree; do not modify files.";

const sendCall = (body: string) => ({
  input: JSON.stringify({ to: "review-ct-49576", message: body }),
});

describe("pickSendingMessage", () => {
  test("finds the turn whose tool call carries the received text", () => {
    const messages = [
      { _id: "older", timestamp: 900, content: "thinking about the queue" },
      { _id: "sender", timestamp: 950, tool_calls: [sendCall(BODY)] },
      { _id: "newer", timestamp: 980, content: "sent it" },
    ];
    expect(pickSendingMessage(messages, 1000, BODY)?._id).toBe("sender");
  });

  test("matches across the JSON escaping of newlines in a tool input", () => {
    const messages = [{ _id: "sender", timestamp: 950, tool_calls: [sendCall(BODY)] }];
    // An excerpt spanning the blank line only matches once the input's string
    // fields are parsed out — the raw input has a literal backslash-n there.
    const spanning = "for plan pl-552.\n\nInspect with git diff";
    expect(pickSendingMessage(messages, 1000, spanning)?._id).toBe("sender");
  });

  test("tolerates re-wrapping and indentation in the excerpt", () => {
    const messages = [{ _id: "sender", timestamp: 950, tool_calls: [sendCall(BODY)] }];
    const rewrapped = "Review  task ct-49576\n   (browser bridge test helper";
    expect(pickSendingMessage(messages, 1000, rewrapped)?._id).toBe("sender");
  });

  test("prefers the send over a later turn that quotes it back", () => {
    const messages = [
      { _id: "sender", timestamp: 950, tool_calls: [sendCall(BODY)] },
      { _id: "quote", timestamp: 990, content: BODY },
    ];
    expect(pickSendingMessage(messages, 1000, BODY)?._id).toBe("sender");
  });

  test("reaches forward when the sender's clock ran behind delivery", () => {
    const messages = [
      { _id: "earlier", timestamp: 900, content: "unrelated" },
      { _id: "sender", timestamp: 1100, tool_calls: [sendCall(BODY)] },
    ];
    expect(pickSendingMessage(messages, 1000, BODY)?._id).toBe("sender");
  });

  test("falls back to the last turn before delivery when nothing carries the text", () => {
    const messages = [
      { _id: "older", timestamp: 900, content: "a" },
      { _id: "last", timestamp: 950, content: "b" },
      { _id: "after", timestamp: 1100, content: "c" },
    ];
    expect(pickSendingMessage(messages, 1000, BODY)?._id).toBe("last");
  });

  test("finds the send that waited hours in the queue before delivery", () => {
    const sentAt = 1000 - 5 * 60 * 60 * 1000;
    const messages = [
      { _id: "sender", timestamp: sentAt, tool_calls: [sendCall(BODY)] },
      { _id: "chatter", timestamp: sentAt + 60_000, content: "moved on" },
    ];
    expect(pickSendingMessage(messages, 1000, BODY)?._id).toBe("sender");
  });

  test("declines to guess a spot when the nearest turn is long before delivery", () => {
    const messages = [{ _id: "stale", timestamp: 1000 - 30 * 60 * 1000, content: "unrelated" }];
    expect(pickSendingMessage(messages, 1000, BODY)).toBeNull();
  });

  test("an excerpt too short to be distinctive never claims a turn", () => {
    const messages = [
      { _id: "last", timestamp: 950, content: "b" },
      { _id: "hit", timestamp: 960, tool_calls: [{ input: "the" }] },
    ];
    // "the" would match almost anything, so the search is skipped and the
    // fallback answers with the newest turn before delivery.
    expect(pickSendingMessage(messages, 1000, "the")?._id).toBe("hit");
    expect(pickSendingMessage([{ _id: "last", timestamp: 950, content: "b" }], 1000, "the")?._id).toBe("last");
  });

  test("no turn before delivery and no match yields nothing", () => {
    expect(pickSendingMessage([{ _id: "after", timestamp: 1100, content: "c" }], 1000, "")).toBeNull();
  });
});

describe("listSessionThreads", () => {
  // The ledger keeps every delivered row, so a person's history only grows. Prod read all of it, bodies included, to
  // show the newest 600, and ran out of its 64 MB (eg-6814). convex-test has no memory cap; it refuses the same read
  // at Convex's 16 MiB per transaction.
  test("a history larger than one query may read still shows its newest messages, whole and without gaps", async () => {
    const t = convexTest({ schema, modules: allModules, transactionLimits: true });
    const { me, from, to } = await t.run(async (ctx) => {
      const me = await ctx.db.insert("users", { name: "Busy" } as any);
      const session = (short_id: string) => ctx.db.insert("conversations", {
        user_id: me, agent_type: "claude_code", session_id: short_id, short_id, started_at: 1, updated_at: 1,
        message_count: 0, is_private: true, status: "active",
      } as any);
      return { me, from: await session("jxsendr"), to: await session("jxrecvr") };
    });
    const body = (n: number) => `message ${n} ${"x".repeat(20_000)}`;
    let sent = 0;
    // In batches, so the seeding stays inside the write limits of one transaction.
    const sendUntil = async (total: number) => {
      while (sent < total) {
        await t.run(async (ctx) => {
          for (const end = Math.min(sent + 200, total); sent < end; sent++) {
            await ctx.db.insert("pending_messages", {
              conversation_id: to, from_conversation_id: from, from_user_id: me, owner_user_id: me,
              content: formatSessionMessage("jxsendr", body(sent)), status: "delivered", created_at: 1000 + sent, retry_count: 0,
            });
          }
        });
      }
    };
    const shown = async () =>
      (await t.withIdentity({ subject: `${me}|session` }).query(api.sessionThreads.listSessionThreads, {})).links.map((l) => l.body);
    const newest = (count: number) => Array.from({ length: count }, (_, i) => body(sent - 1 - i));

    await sendUntil(100);
    expect(await shown()).toEqual(newest(100));

    await sendUntil(4000); // 80 MB
    const links = await shown();
    expect(links.length).toBeGreaterThanOrEqual(100);
    expect(links).toEqual(newest(links.length));
  }, 120_000);
});
