// The daemon's pending read (collectDeliverableForOwner) on the real schema and its indexes. Read as the account's 500
// oldest rows, one device's stuck backlog hid every other device's messages: on Dec 1 a fleet of line hosts held
// hours of pending Build briefs (about 28 KB each), and no other machine of the account delivered anything from 23:07Z
// to 07:40Z. Convex caps a function at 4096 index reads and 16 MiB (sessionQueryCore.ts), which the read is held to.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { collectDeliverableForOwner, countOldContinues, markOldContinuesCounted, pendingBacklogPage, pendingForDevice } from "./pendingMessages";
import { UNOWNED_TARGET_DEVICE } from "./pendingMessageWrites";
import { makeQueueWaitDb } from "./lib/queueWait";

const modules = {
  "./_generated/api.ts": () => import("./_generated/api"),
  "./_generated/server.ts": () => import("./_generated/server"),
};
const BRIEF = "x".repeat(32 * 1024);
const MiB = 1024 * 1024;

// The read through a db that counts index reads and the bytes of every document they return.
function measured(db: any) {
  const spent = { reads: 0, bytes: 0, byIndex: {} as Record<string, number> };
  const count = <T>(doc: T): T => { if (doc) spent.bytes += Buffer.byteLength(JSON.stringify(doc)); return doc; };
  const range = (r: any): any => ({
    take: async (n: number) => (await r.take(n)).map(count),
    first: async () => count(await r.first()),
    collect: async () => (await r.collect()).map(count),
    order: (o: "asc" | "desc") => range(r.order(o)),
  });
  return {
    spent,
    db: {
      get: async (id: any) => { spent.reads++; return count(await db.get(id)); },
      query: (table: string) => ({ withIndex: (name: string, b: any) => {
        spent.reads++;
        spent.byIndex[name] = (spent.byIndex[name] ?? 0) + 1;
        return range(db.query(table).withIndex(name, b));
      } }),
    },
  };
}

// Rows of one owner, inserted in order: the read takes the oldest first within each index.
const conversation = (ctx: any, user: any, owner_device_id?: string) => ctx.db.insert("conversations", {
  user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: 1,
  message_count: 0, is_private: false, status: "active", ...(owner_device_id ? { owner_device_id } : {}),
} as any);
let at = 0;
const queue = (ctx: any, user: any, conversation_id: any, content: string, target?: string) => ctx.db.insert("pending_messages", {
  conversation_id, from_user_id: user, owner_user_id: user, content, status: "pending", created_at: ++at, retry_count: 0,
  ...(target !== undefined ? { target_device_id: target } : {}),
} as any);
const owner = (t: ReturnType<typeof convexTest>) => t.run((ctx) => ctx.db.insert("users", { name: "Owner" } as any));

test("a busy session and a newer session on the same device both get their oldest message", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const expected = await t.run(async (ctx) => {
    const busy = await conversation(ctx, user, "laptop");
    const oldest = await queue(ctx, user, busy, "first", "laptop");
    for (let i = 1; i < 250; i++) await queue(ctx, user, busy, "later", "laptop");
    const fresh = await queue(ctx, user, await conversation(ctx, user, "laptop"), "new", "laptop");
    return [oldest, fresh];
  });
  const rows = await t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, "laptop")).map(r => r._id));
  expect(rows).toEqual(expected);
});

test("a busy session leaves room for 50 other sessions inside the read and byte limits", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const others = await t.run(async (ctx) => {
    const session = await conversation(ctx, user, "laptop");
    for (let i = 0; i < 250; i++) await queue(ctx, user, session, BRIEF, "laptop");
    for (let i = 0; i < 100; i++) await queue(ctx, user, await conversation(ctx, user), BRIEF, UNOWNED_TARGET_DEVICE);
    const ids = [];
    for (let i = 0; i < 60; i++) ids.push(String(await conversation(ctx, user, "laptop")));
    for (const id of ids) await queue(ctx, user, id, BRIEF, "laptop");
    return ids;
  });
  const { sessions, spent } = await t.run(async (ctx) => {
    const m = measured(ctx.db);
    const rows = await collectDeliverableForOwner(m, user, "laptop");
    return { sessions: rows.map(r => String(r.conversation_id)), spent: m.spent };
  });
  expect(sessions.filter(id => others.includes(id))).toHaveLength(50);
  expect(spent.bytes).toBeGreaterThan(450 * BRIEF.length);
  expect(spent.bytes).toBeLessThan(16 * MiB);
  expect(spent.reads).toBeLessThan(4096);
}, 120_000);

// Held sessions keep their rows pending, so each read sees the same rows: the read is called again with the spread_next
// the last one returned, as the daemon's poll does.
const reachedIn = async (t: ReturnType<typeof convexTest>, user: any, reads: number) => {
  const reached = new Set<string>();
  let after: any;
  for (let i = 0; i < reads; i++) {
    const rows = await t.run((ctx) => collectDeliverableForOwner(ctx as any, user, "laptop", after));
    rows.forEach((r: any) => reached.add(String(r.conversation_id)));
    after = rows.find((r: any) => r.spread_next)?.spread_next;
  }
  return reached;
};

test("held sessions cannot keep every spread slot: 61 more sessions are all reached within two reads", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const held = await t.run(async (ctx) => {
    const busy = await conversation(ctx, user, "laptop");
    for (let i = 0; i < 250; i++) await queue(ctx, user, busy, "later", "laptop");
    const ids: string[] = [];
    for (let i = 0; i < 61; i++) {
      const session = await conversation(ctx, user, "laptop");
      await queue(ctx, user, session, "held", "laptop");
      ids.push(String(session));
    }
    return ids;
  });
  const reached = await reachedIn(t, user, 2);
  expect(held.filter((id) => !reached.has(id))).toEqual([]);
}, 120_000);

test("200 held sessions of one row each fill the device read, and the 201st is still reached", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const last = await t.run(async (ctx) => {
    for (let i = 0; i < 200; i++) await queue(ctx, user, await conversation(ctx, user, "laptop"), "held", "laptop");
    const session = await conversation(ctx, user, "laptop");
    await queue(ctx, user, session, "new", "laptop");
    return String(session);
  });
  expect((await reachedIn(t, user, 1)).has(last)).toBe(true);
}, 120_000);

test("a device with fewer than 200 rows skips the conversation index", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  await t.run(async (ctx) => {
    const session = await conversation(ctx, user, "laptop");
    for (let i = 0; i < 199; i++) await queue(ctx, user, session, "queued", "laptop");
  });
  const spent = await t.run(async (ctx) => {
    const m = measured(ctx.db);
    await collectDeliverableForOwner(m, user, "laptop");
    return m.spent;
  });
  expect(spent.byIndex.by_owner_status_device_conversation ?? 0).toBe(0);
});

test("600 large stuck rows on another device: this device still gets its fresh row, inside Convex's read limits", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const fresh = await t.run(async (ctx) => {
    for (let i = 0; i < 600; i++) await queue(ctx, user, await conversation(ctx, user, "line-host"), BRIEF, "line-host");
    return queue(ctx, user, await conversation(ctx, user, "laptop"), "a fresh brief", "laptop");
  });
  const { rows, spent } = await t.run(async (ctx) => {
    const m = measured(ctx.db);
    const found = await collectDeliverableForOwner(m as any, user, "laptop");
    return { rows: found.map((r: any) => r._id), spent: m.spent };
  });
  expect(rows).toEqual([fresh]);
  expect(spent.bytes).toBeLessThan(16 * MiB);
  expect(spent.reads).toBeLessThan(4096);
}, 120_000);

test("600 large stuck rows of this device's own, one a session: it drains them 250 at a time, oldest first, inside the same limits", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const firstRow = await t.run(async (ctx) => {
    let first: any;
    for (let i = 0; i < 600; i++) {
      const id = await queue(ctx, user, await conversation(ctx, user, "laptop"), BRIEF, "laptop");
      first ??= id;
    }
    return first;
  });
  const { rows, spent } = await t.run(async (ctx) => {
    const m = measured(ctx.db);
    const found = await collectDeliverableForOwner(m as any, user, "laptop");
    return { rows: found.map((r: any) => r._id), spent: m.spent };
  });
  expect(rows).toHaveLength(250);
  expect(rows[0]).toBe(firstRow);
  expect(spent.bytes).toBeLessThan(16 * MiB);
  expect(spent.reads).toBeLessThan(4096);
}, 120_000);

test("a conversation's row from before the stamp, past the account-wide read, still goes out before its newer one", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const old = await t.run(async (ctx) => {
    for (let i = 0; i < 100; i++) await queue(ctx, user, await conversation(ctx, user, "line-host"), "stuck", "line-host");
    const mine = await conversation(ctx, user, "laptop");
    const before = await queue(ctx, user, mine, "queued before the stamp");
    await queue(ctx, user, mine, "queued after", "laptop");
    return before;
  });
  const rows = await t.run(async (ctx) => (await collectDeliverableForOwner(ctx as any, user, "laptop")).map((r: any) => r._id));
  expect(rows).toEqual([old]);
});

test("an unowned conversation's row reaches the owner's devices through its stamp, past another device's backlog", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const unowned = await t.run(async (ctx) => {
    for (let i = 0; i < 100; i++) await queue(ctx, user, await conversation(ctx, user, "line-host"), "stuck", "line-host");
    return queue(ctx, user, await conversation(ctx, user), "first come", UNOWNED_TARGET_DEVICE);
  });
  const rows = await t.run(async (ctx) => (await collectDeliverableForOwner(ctx as any, user, "laptop")).map((r: any) => r._id));
  expect(rows).toEqual([unowned]);
});

test("the backlog count groups rows by owner and device, with the oldest of each and no message text, a page at a time", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const first = await t.run(async (ctx) => {
    const host = await conversation(ctx, user, "line-host");
    const oldest = await queue(ctx, user, host, BRIEF, "line-host");
    for (let i = 0; i < 2; i++) await queue(ctx, user, host, BRIEF, "line-host");
    await queue(ctx, user, await conversation(ctx, user, "laptop"), "mine", "laptop");
    await queue(ctx, user, await conversation(ctx, user), "unowned", UNOWNED_TARGET_DEVICE);
    await ctx.db.patch(await queue(ctx, user, host, "delivered already", "line-host"), { status: "delivered" } as any);
    return ((await ctx.db.get(oldest)) as any).created_at as number;
  });
  const totals = new Map<string, { count: number; oldest: number }>();
  let cursor: string | null = null, pages = 0, said = "";
  for (;;) {
    const page: any = await t.run((ctx) => (pendingBacklogPage as any)._handler(ctx, { cursor, numItems: 2 }));
    pages++;
    said += JSON.stringify(page);
    for (const g of page.groups) {
      const key = `${g.owner_device_id}:${g.status}`, had = totals.get(key);
      totals.set(key, { count: (had?.count ?? 0) + g.count, oldest: Math.min(had?.oldest ?? Infinity, g.oldest_created_at) });
      expect(g.owner_user_id).toBe(String(user));
    }
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  expect(pages).toBeGreaterThan(1);
  expect(Object.fromEntries(totals)).toEqual({
    "line-host:pending": { count: 3, oldest: first },
    "laptop:pending": { count: 1, oldest: first + 3 },
    "none:pending": { count: 1, oldest: first + 4 },
  });
  expect(said).not.toContain("xxxx");
  expect(said).not.toContain("mine");
});

test("a person moving a message first reaches the first scan even past the device and rotation limits", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const { target, report, prompt } = await t.run(async (ctx) => {
    const busy = await conversation(ctx, user, "laptop");
    for (let i = 0; i < 200; i++) await queue(ctx, user, busy, "busy", "laptop");
    const ids = [];
    for (let i = 0; i < 61; i++) ids.push(await conversation(ctx, user, "laptop"));
    const target = ids.sort().pop()!;
    for (const id of ids) await queue(ctx, user, id, "background", "laptop");
    const report = await queue(ctx, user, target, "scheduled report", "laptop");
    const prompt = await queue(ctx, user, target, "my question", "laptop");
    await ctx.db.patch(prompt, { human: true });
    return { target, report, prompt };
  });
  const head = () => t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, "laptop"))
    .filter(row => row.conversation_id === target).map(row => row._id));
  expect(await head()).toEqual([report]);
  await t.run(ctx => ctx.db.patch(prompt, { queue_at: 0 }));
  expect(await head()).toEqual([prompt]);
});

test("rotation respects queue order after newer sends fill the recent human window", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const { target, prompt } = await t.run(async (ctx) => {
    const busy = await conversation(ctx, user, "laptop");
    for (let i = 0; i < 200; i++) await queue(ctx, user, busy, "busy", "laptop");
    const target = await conversation(ctx, user, "laptop");
    await queue(ctx, user, target, "scheduled", "laptop");
    const prompt = await queue(ctx, user, target, "question", "laptop");
    await ctx.db.patch(prompt, { human: true, queue_at: 0 });
    for (let i = 0; i < 12; i++) await ctx.db.patch(await queue(ctx, user, busy, "later", "laptop"), { human: true });
    return { target, prompt };
  });
  const rows = await t.run(ctx => collectDeliverableForOwner(ctx, user, "laptop"));
  expect(rows.filter(row => row.conversation_id === target).map(row => row._id)).toEqual([prompt]);
});

// Each case is a deep backlog whose plain rows the scans read safely, with a moved row in every session on top.
for (const { name, row, moved, conversationBytes = 0, least } of [
  { name: "small moved rows", row: BRIEF, moved: "x".repeat(4 * 1024), least: 50 },
  { name: "moved rows as large as the rest", row: BRIEF, moved: BRIEF, least: 5 },
  { name: "three-byte characters", row: "\u6f22".repeat(8_000), moved: "\u6f22".repeat(8_000), least: 50 },
  { name: "two-byte characters", row: "\u0436".repeat(12_000), moved: "\u0436".repeat(12_000), least: 50 },
  { name: "large conversation documents", row: "x".repeat(24 * 1024), moved: "x".repeat(24 * 1024), conversationBytes: 6 * 1024, least: 20 },
]) {
  test(`moved rows in every session keep the read inside the byte limit: ${name}`, async () => {
    const t = convexTest(schema, modules);
    const user = await owner(t);
    const front = await t.run(async (ctx) => {
      const session = async (device?: string) => {
        const id = await conversation(ctx, user, device);
        if (conversationBytes) await ctx.db.patch(id, { title: "x".repeat(conversationBytes) });
        return id;
      };
      const ids = [];
      for (let i = 0; i < 260; i++) {
        const id = await session("laptop");
        await queue(ctx, user, id, row, "laptop");
        ids.push(id);
      }
      for (let i = 0; i < 100; i++) await queue(ctx, user, await session(), row, UNOWNED_TARGET_DEVICE);
      const rows = [];
      for (const id of ids) {
        const first = await queue(ctx, user, id, moved, "laptop");
        await ctx.db.patch(first, { queue_at: 0 });
        rows.push(String(first));
      }
      return rows;
    });
    const { heads, spent } = await t.run(async (ctx) => {
      const m = measured(ctx.db);
      return { heads: (await collectDeliverableForOwner(m, user, "laptop")).map(r => String(r._id)), spent: m.spent };
    });
    expect(spent.bytes).toBeLessThan(15.75 * MiB);
    expect(spent.reads).toBeLessThan(4096);
    expect(heads.filter(id => front.includes(id)).length).toBeGreaterThanOrEqual(least);
  }, 120_000);
}

// The relay's query answers with fields of each row's conversation, measured here from the handler down.
test("the relay's whole query stays inside the byte limit, and still says where each session takes messages", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const row = "x".repeat(24 * 1024);
  const target = { kind: "herdr" as const, socket: "/tmp/herdr.sock", pane: "p1" };
  const front = await t.run(async (ctx) => {
    const session = async (device?: string) => {
      const id = await conversation(ctx, user, device);
      await ctx.db.patch(id, { title: "x".repeat(6 * 1024), register_only: true, delivery_target: target } as any);
      return id;
    };
    const ids = [];
    for (let i = 0; i < 260; i++) {
      const id = await session("laptop");
      await queue(ctx, user, id, row, "laptop");
      ids.push(id);
    }
    for (let i = 0; i < 100; i++) await queue(ctx, user, await session(), row, UNOWNED_TARGET_DEVICE);
    const rows = [];
    for (const id of ids) {
      const first = await queue(ctx, user, id, row, "laptop");
      await ctx.db.patch(first, { queue_at: 0 });
      rows.push(String(first));
    }
    return rows;
  });
  const { rows, sessionIds, spent } = await t.run(async (ctx) => {
    const m = measured(ctx.db);
    const auth = { getUserIdentity: async () => ({ subject: `${user}|session` }) };
    const rows = await (pendingForDevice as any)._handler({ db: m.db, auth }, { device_id: "laptop" });
    const spent = { ...m.spent };
    return { rows, spent, sessionIds: await Promise.all(rows.map(async (r: any) => ((await ctx.db.get(r.conversation_id)) as any).session_id)) };
  });
  expect(spent.bytes).toBeLessThan(15.75 * MiB);
  expect(spent.reads).toBeLessThan(4096);
  expect(rows.filter((r: any) => front.includes(String(r._id))).length).toBeGreaterThanOrEqual(20);
  expect(rows.map((r: any) => r.session_id)).toEqual(sessionIds);
  expect(rows.map((r: any) => r.delivery_target)).toEqual(rows.map(() => target));
}, 120_000);

test("a moved message goes first in an unowned session whose reports fill the unowned read", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const prompt = await t.run(async (ctx) => {
    const session = await conversation(ctx, user);
    for (let i = 0; i < 121; i++) await queue(ctx, user, session, "report", UNOWNED_TARGET_DEVICE);
    const row = await queue(ctx, user, session, "question", UNOWNED_TARGET_DEVICE);
    await ctx.db.patch(row, { human: true, queue_at: 0 });
    return row;
  });
  expect(await t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, "laptop")).map(r => r._id))).toEqual([prompt]);
});

// On 2026-12-23 five sessions moved off a dead Mac kept their messages stamped for it. The account had more than 50
// older rows stuck elsewhere, so the new machine was never offered them, and the inbox read "Queue stuck" for days.
test("a session moved to another device takes its waiting messages along, past the account's backlog", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const { session, pending, held, givenUp } = await t.run(async (ctx) => {
    const stuck = await conversation(ctx, user, "other-host");
    for (let i = 0; i < 60; i++) await queue(ctx, user, stuck, "stuck", "other-host");
    const session = await conversation(ctx, user, "old-mac");
    const pending = await queue(ctx, user, session, "report", "old-mac");
    const held = await queue(ctx, user, session, "for later", "old-mac");
    await ctx.db.patch(held, { status: "held" });
    const givenUp = await queue(ctx, user, session, "tried", "old-mac");
    await ctx.db.patch(givenUp, { status: "undeliverable" });
    return { session, pending, held, givenUp };
  });
  const offered = (device: string) => t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, device)).map(r => r._id));
  const move = (owner_device_id: string | undefined) => t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(session, { owner_device_id }));
  const target = (id: any) => t.run(async (ctx: any) => (await ctx.db.get(id)).target_device_id);

  await move("laptop");
  expect(await offered("laptop")).toEqual([pending]);
  expect(await offered("old-mac")).toEqual([]);
  expect(await target(held)).toBe("laptop");
  // The stuck message healer puts a given up row back to pending; the new machine is offered it in its turn.
  await t.run(async (ctx: any) => {
    await ctx.db.patch(pending, { status: "delivered" });
    await ctx.db.patch(givenUp, { status: "pending" });
  });
  expect(await offered("laptop")).toEqual([givenUp]);
  await move(undefined);
  expect(await target(givenUp)).toBe(UNOWNED_TARGET_DEVICE);
});

test("a session moved with a long queue takes every message along", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const session = await t.run(async (ctx) => {
    const session = await conversation(ctx, user, "old-mac");
    for (let i = 0; i < 230; i++) await queue(ctx, user, session, "report", "old-mac");
    return session;
  });
  await t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(session, { owner_device_id: "laptop" }));
  const targets = await t.run(async (ctx: any) => (await ctx.db.query("pending_messages").collect()).map((r: any) => r.target_device_id));
  expect(targets.filter((d: string) => d === "laptop")).toHaveLength(230);
});

// A fresh role restart carries the old seat's queue to a new session (orgRoles carrySeat).
test("a message carried to another session goes out from that session's device, past the account's backlog", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const { seat, row } = await t.run(async (ctx) => {
    const stuck = await conversation(ctx, user, "other-host");
    for (let i = 0; i < 60; i++) await queue(ctx, user, stuck, "stuck", "other-host");
    const row = await queue(ctx, user, await conversation(ctx, user, "dead-mac"), "question", "dead-mac");
    return { seat: await conversation(ctx, user, "live-mac"), row };
  });
  await t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(row, { conversation_id: seat }));
  expect(await t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, "live-mac")).map(r => r._id))).toEqual([row]);
});

test("a moved message goes first when it was queued for a device the session has left", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const prompt = await t.run(async (ctx) => {
    const stuck = await conversation(ctx, user, "other-host");
    for (let i = 0; i < 60; i++) await queue(ctx, user, stuck, "stuck", "other-host");
    const session = await conversation(ctx, user, "laptop");
    await queue(ctx, user, session, "report", "old-host");
    const row = await queue(ctx, user, session, "question", "old-host");
    await ctx.db.patch(row, { human: true, queue_at: 0 });
    await queue(ctx, user, session, "newer", "laptop");
    return row;
  });
  expect(await t.run(async (ctx) => (await collectDeliverableForOwner(ctx, user, "laptop")).map(r => r._id))).toEqual([prompt]);
});

test("pending_hold_reason mirrors a held row, stands while a person's message goes ahead of it, and drops on a device move", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const { session, held } = await t.run(async (ctx) => {
    const session = await conversation(ctx, user, "bench");
    const held = await queue(ctx, user, session, "start antigravity", "bench");
    await ctx.db.patch(session, { has_pending_messages: true });
    return { session, held };
  });

  // Daemon records a per-session hold reason on the head pending row -> mirrored onto conversation.
  const reason = "antigravity is not installed on this machine; start the conversation again to send it";
  await t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(held, { status: "pending", delivery_disposition_reason: reason }));
  expect(await t.run((ctx) => ctx.db.get(session))).toMatchObject({ pending_hold_reason: reason });

  // A person's message placed ahead of the held row leaves that one held.
  const humanRow = await t.run(async (ctx: any) => {
    const db = makeQueueWaitDb(ctx.db, ctx.db);
    const id = await db.insert("pending_messages", {
      conversation_id: session,
      from_user_id: user,
      owner_user_id: user,
      target_device_id: "bench",
      content: "human message",
      status: "pending",
      human: true,
      created_at: Date.now(),
      queue_at: 0,
      retry_count: 0,
    });
    return id;
  });
  expect(await t.run((ctx) => ctx.db.get(session))).toMatchObject({ pending_hold_reason: reason });
  await t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(humanRow, { status: "delivered", delivered_at: Date.now() }));
  expect(await t.run((ctx) => ctx.db.get(session))).toMatchObject({ pending_hold_reason: reason });

  // Moving the session to another device drops the old machine's hold on pending rows and on the conversation.
  await t.run((ctx: any) => makeQueueWaitDb(ctx.db, ctx.db).patch(session, { owner_device_id: "mac" }));
  expect((await t.run((ctx) => ctx.db.get(held)))?.delivery_disposition_reason).toBeUndefined();
  expect((await t.run((ctx) => ctx.db.get(held)))?.target_device_id).toBe("mac");
  expect((await t.run((ctx) => ctx.db.get(session)))?.pending_hold_reason).toBeUndefined();
});

test("the first pass counts old automatic continues and held messages, once, and changes none", async () => {
  const t = convexTest(schema, modules);
  const user = await owner(t);
  const now = Date.now();
  const rows = await t.run(async (ctx: any) => {
    const session = await conversation(ctx, user, "bench");
    const old = await queue(ctx, user, session, "continue", "bench");
    await ctx.db.patch(old, { client_id: `auto-switch-continue-${session}-1`, created_at: now - 25 * 60 * 60_000 });
    const held = await queue(ctx, user, session, "hello", "bench");
    await ctx.db.patch(held, { delivery_disposition_reason: "its folder is missing" });
    // A person's own message under an id of the same shape is not one of them.
    const report = await queue(ctx, user, session, "Please review the report", "bench");
    await ctx.db.patch(report, { client_id: "revive-report", human: true, created_at: now - 25 * 60 * 60_000 });
    return [old, held, report];
  });
  expect(await t.run((ctx) => (countOldContinues as any)._handler(ctx, { now }))).toEqual({ continues: 1, held: 1 });
  await t.run((ctx) => (markOldContinuesCounted as any)._handler(ctx, {}));
  expect(await t.run((ctx) => (countOldContinues as any)._handler(ctx, { now }))).toBeNull();
  expect(await t.run(async (ctx) => Promise.all(rows.map(async (id: any) => ((await ctx.db.get(id)) as any)?.status)))).toEqual(["pending", "pending", "pending"]);
});
