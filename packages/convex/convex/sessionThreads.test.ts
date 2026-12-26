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

    for (const total of [2000, 4000]) { // 40 MB, then 80 MB
      await sendUntil(total);
      const links = await shown();
      expect(links.length).toBeGreaterThanOrEqual(100);
      expect(links).toEqual(newest(links.length));
    }
  }, 120_000);

  // Two people with a session each, and a queue the test fills. Every write and read runs under Convex's limits.
  async function world() {
    const t = convexTest({ schema, modules: allModules, transactionLimits: true });
    const person = (name: string, short_id: string) => t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name } as any);
      const session = await ctx.db.insert("conversations", {
        user_id: user, agent_type: "claude_code", session_id: short_id, short_id, title: `${name}'s session`, project_path: "/work",
        started_at: 1, updated_at: 2, message_count: 3, is_private: true, status: "active",
      } as any);
      return { user, session };
    });
    const me = await person("Me", "jxminee");
    const mate = await person("Mate", "jxmatee");
    const queue = async (rows: Array<{ content: string; created_at: number } & Record<string, unknown>>) => {
      for (let i = 0; i < rows.length; i += 200) {
        await t.run(async (ctx) => {
          for (const row of rows.slice(i, i + 200)) {
            await ctx.db.insert("pending_messages", {
              conversation_id: me.session, from_user_id: me.user, owner_user_id: me.user, status: "delivered", retry_count: 0, ...row,
            } as any);
          }
        });
      }
    };
    const list = (user: string | null, args: { limit?: number } = {}) =>
      (user ? t.withIdentity({ subject: `${user}|session` }) : t).query(api.sessionThreads.listSessionThreads, args);
    return { me, mate, queue, list };
  }
  const said = (body: string, from = "jxminee") => formatSessionMessage(from, body);
  const many = (count: number, at: number, content: (i: number) => string) =>
    Array.from({ length: count }, (_, i) => ({ content: content(i), created_at: at + i }));

  test("newer messages that are not between sessions neither break the read nor hide the ones that are", async () => {
    const large = await world();
    await large.queue(many(400, 1000, (i) => said(`${i} ${"x".repeat(20_000)}`)));
    await large.queue(many(800, 5000, () => "y".repeat(20_000)));
    expect(Array.isArray((await large.list(large.me.user)).links)).toBe(true);

    const short = await world();
    await short.queue(many(50, 1000, (i) => said(`short ${i}`)));
    await short.queue(many(2000, 5000, () => "y".repeat(200)));
    expect((await short.list(short.me.user)).links.map((l) => l.body)).toEqual(Array.from({ length: 50 }, (_, i) => `short ${49 - i}`));
  }, 120_000);

  test("newest is by time, whatever the status", async () => {
    const w = await world();
    const statuses = ["pending", "injected", "held", "failed", "undeliverable", "cancelled"];
    await w.queue(many(700, 1000, (i) => said(`delivered ${i}`)));
    await w.queue(statuses.map((status, i) => ({ content: said(status), status, created_at: 5000 + i })));
    const { links } = await w.list(w.me.user);
    expect(links.map((l) => l.body)).toEqual([...statuses].reverse().concat(Array.from({ length: 594 }, (_, i) => `delivered ${699 - i}`)));
    expect((await w.list(w.me.user, { limit: 5 })).links.map((l) => l.status)).toEqual([...statuses].reverse().slice(0, 5));
  });

  test("a self-send shows once and names its sender from the wrapper, in the shape the page reads", async () => {
    const w = await world();
    await w.queue([{ content: said("note to self"), created_at: 1000, delivered_at: 1001 }]);
    const { links, nodes, generatedAt } = await w.list(w.me.user);
    expect(links).toEqual([{
      _id: expect.any(String), created_at: 1000, delivered_at: 1001, status: "delivered", retry_count: 0,
      from_id: w.me.session, to_id: w.me.session, from_short: "jxminee", from_user_id: w.me.user, cross_user: false, body: "note to self",
    }]);
    expect(nodes).toEqual([{
      _id: w.me.session, short_id: "jxminee", title: "Me's session", project_path: "/work", agent_type: "claude_code",
      message_count: 3, updated_at: 2, status: "active", user_id: w.me.user, is_subagent: false, resolved: true,
    }]);
    expect(generatedAt).toEqual(expect.any(Number));
  });

  test("a teammate's send shows to both, a row from before owners were stored shows to its sender, and nobody else sees either", async () => {
    const w = await world();
    await w.queue([
      { content: said("no owner stored"), created_at: 1000, owner_user_id: undefined },
      { content: said("from a teammate", "jxmatee"), created_at: 2000, from_user_id: w.mate.user, from_conversation_id: w.mate.session },
    ]);
    const mine = (await w.list(w.me.user)).links;
    expect(mine.map((l) => [l.body, l.cross_user, l.from_id])).toEqual([
      ["from a teammate", true, w.mate.session],
      ["no owner stored", false, w.me.session],
    ]);
    expect((await w.list(w.mate.user)).links.map((l) => l.body)).toEqual(["from a teammate"]);

    const { links, nodes } = await w.list(null);
    expect({ links, nodes }).toEqual({ links: [], nodes: [] });
  });

  test("a third person sees none of it", async () => {
    const w = await world();
    await w.queue([{ content: said("ours"), created_at: 1000 }]);
    expect((await w.list(w.mate.user)).links).toEqual([]);
  });
});
