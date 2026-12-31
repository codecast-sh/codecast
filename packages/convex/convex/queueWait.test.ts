import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { makeQueueWaitDb } from "./lib/queueWait";
import { claimPendingMessageForDaemon, enqueuePendingMessage, markPendingDelivered, notifyStuckSend, patchPendingMessageStatus } from "./pendingMessages";

setDefaultTimeout(30_000);

// conversations.pending_since and person_waiting_since follow the queue across
// the writes that move it (lib/queueWait.ts). Writes go through the wrapper the
// way every wrapped mutation's do (functions.ts).

const NOW = 1_800_000_000_000;
const MIN = 60_000;

async function setup(conv: Record<string, any> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const user = await ctx.db.insert("users", { name: "Me" } as any);
    const id = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0, ...conv } as any);
    return { user, conv: id };
  });
  const write = <T,>(fn: (db: any) => Promise<T>): Promise<T> => t.run(async (ctx: any) => fn(makeQueueWaitDb(ctx.db, ctx.db)));
  const row = (at: number, human: boolean, status = "pending") => ({ conversation_id: ids.conv, from_user_id: ids.user, content: "go", status, created_at: at, retry_count: 0, ...(human ? { human: true } : {}) });
  /** A send as the enqueue path writes it: the message, then the flag. */
  const send = (at: number, human = false) => write(async (db) => {
    const id = await db.insert("pending_messages", row(at, human));
    await db.patch(ids.conv, { has_pending_messages: true });
    return id;
  });
  const settle = (id: any, status = "delivered") => write((db) => db.patch(id, { status }));
  const flag = (up: boolean) => write((db) => db.patch(ids.conv, { has_pending_messages: up }));
  const waits = () => t.run(async (ctx: any) => {
    const c = await ctx.db.get(ids.conv);
    return [c.pending_since ?? null, c.person_waiting_since ?? null];
  });
  return { t, ...ids, row, write, send, settle, flag, waits };
}

// Every way a message can wait that is not its machine's doing (ct-116717): the
// clock counts from when the machine could deliver it, not from when it was
// written. LATER is hours after the message, when the wait it names ends.
describe("the clock starts when the machine may deliver", () => {
  const LATER = NOW + 5 * 60 * MIN;
  afterEach(() => setSystemTime());
  const at = (t: number) => setSystemTime(new Date(t));
  const held = (s: Awaited<ReturnType<typeof setup>>, human = false) => s.write((db) => db.insert("pending_messages", s.row(NOW, human, "held")));

  test("a deferred note released by a fresh message counts from the release", async () => {
    const s = await setup();
    const note = await held(s);
    at(LATER);
    // As enqueuePendingMessage writes it: the new row, the released note, the flag.
    await s.write(async (db) => {
      await db.insert("pending_messages", s.row(LATER, false));
      await db.patch(note, { status: "pending" });
      await db.patch(s.conv, { has_pending_messages: true });
    });
    expect(await s.waits()).toEqual([LATER, null]);
  });

  test("the same through the real send path: a note deferred on a cold session, then a worker's report", async () => {
    const s = await setup({ owner_device_id: "desk" });
    const enqueue = (fields: any) => s.t.run(async (ctx: any) => {
      const db = makeQueueWaitDb(ctx.db, ctx.db);
      return enqueuePendingMessage({ db, scheduler: ctx.scheduler } as any, await ctx.db.get(s.conv), s.user, fields);
    });
    at(NOW);
    await enqueue({ content: "You now report to the lead.", client_id: "note", defer: true });
    expect(await s.waits()).toEqual([null, null]);
    at(LATER);
    await enqueue({ content: "The report is in.", client_id: "report" });
    const rows: any[] = await s.t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(rows.map((r) => [r.client_id, r.status, r.created_at])).toEqual([["note", "pending", NOW], ["report", "pending", LATER]]);
    expect(await s.waits()).toEqual([LATER, null]);
  });

  test("a person's message held by a stop and send counts from the end of the turn it waited out", async () => {
    const s = await setup();
    const later = await held(s, true);
    at(LATER);
    await s.settle(later, "pending");
    await s.flag(true);
    expect(await s.waits()).toEqual([LATER, LATER]);
  });

  test("a released note behind an older undelivered message leaves the older wait standing, then takes over with its own", async () => {
    const s = await setup();
    const note = await held(s);
    const first = await s.send(NOW + MIN);
    at(LATER);
    await s.settle(note, "pending");
    expect(await s.waits()).toEqual([NOW + MIN, null]);
    await s.settle(first);
    expect(await s.waits()).toEqual([LATER, null]);
  });

  test("a retry of a failed delivery keeps the first clock, so a machine that keeps failing still reads as stuck", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    at(LATER);
    for (const status of ["injected", "pending", "failed", "pending", "undeliverable", "pending", "pending"]) await s.settle(id, status);
    await s.flag(true);
    expect(await s.waits()).toEqual([NOW, NOW]);
  });

  test("an unconfirmed message its sender sends again counts from then", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    await s.write((db) => db.patch(id, { status: "failed", delivery_disposition_reason: "unconfirmed" }));
    await s.flag(false);
    at(LATER);
    await s.settle(id, "pending");
    await s.flag(true);
    expect(await s.waits()).toEqual([LATER, LATER]);
  });

  const migration = async (s: Awaited<ReturnType<typeof setup>>) => ({
    batch_id: "b", to_device_id: "desk", started_at: NOW,
    migration_id: await s.t.run((ctx: any) => ctx.db.insert("session_migrations", { user_id: s.user, batch_id: "b", conversation_id: s.conv, session_id: "s", direction: "to_local", from_device_id: "cloud", to_device_id: "desk", mode: "graceful", status: "queued", created_at: NOW, updated_at: NOW } as any)),
  });
  const holds: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => any, Record<string, any>]> = [
    ["waiting in the work queue to start", () => ({ start_queue_key: 7 }), { start_queue_key: undefined }],
    ["being placed on a cloud host", () => ({ cloud_placement: "pending" }), { cloud_placement: undefined }],
    ["being moved to another machine", async (s) => ({ migration: await migration(s) }), { migration: undefined }],
    ["stopped for safety", () => ({ pending_api_error: true, pending_api_error_kind: "safety" }), { pending_api_error: undefined, pending_api_error_kind: undefined }],
    ["between the old delivery rail and the new", () => ({ execution_protocol_state: "legacy-quiescing" }), { execution_protocol_state: "fenced" }],
  ];
  for (const [what, hold, lift] of holds) test(`a session ${what} counts from when that ends`, async () => {
    const s = await setup();
    const fields = await hold(s);
    await s.write((db) => db.patch(s.conv, fields));
    const first = await s.send(NOW);
    await s.send(NOW + MIN, true);
    at(LATER);
    await s.write((db) => db.patch(s.conv, lift));
    expect(await s.waits()).toEqual([LATER, LATER]);
    // The next message in the queue waited out the same hold.
    await s.settle(first);
    expect(await s.waits()).toEqual([LATER, LATER]);
  });

  test("a session handed to another machine counts from the handover, and the same machine reporting again changes nothing", async () => {
    const s = await setup({ owner_device_id: "laptop" });
    await s.send(NOW);
    at(LATER);
    await s.write((db) => db.patch(s.conv, { owner_device_id: "laptop", session_error: undefined }));
    expect(await s.waits()).toEqual([NOW, null]);
    await s.write((db) => db.patch(s.conv, { owner_device_id: "desk" }));
    expect(await s.waits()).toEqual([LATER, null]);
  });

  test("a queue carried to a new seat counts from the handover, and leaves the old seat's behind", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    await s.send(NOW + MIN);
    const to = await s.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0 } as any));
    at(LATER);
    await s.write(async (db) => {
      await db.patch(id, { conversation_id: to });
      await db.patch(to, { has_pending_messages: true });
    });
    expect(await s.waits()).toEqual([NOW + MIN, null]);
    const seat: any = await s.t.run((ctx: any) => ctx.db.get(to));
    expect([seat.pending_since, seat.person_waiting_since]).toEqual([LATER, LATER]);
  });

  // Nothing holds these back: the machine has the message from the send on.
  for (const [what, conv] of [["snoozed", { inbox_snoozed_until: LATER }], ["stopped, so its process must restart", { status: "completed" }], ["whose priority is paused", { parked_wake_kind: "priority" }]] as const) {
    test(`a session ${what} counts from the send`, async () => {
      const s = await setup(conv);
      await s.send(NOW);
      at(LATER);
      await s.write((db) => db.patch(s.conv, { status: "active", inbox_snoozed_until: undefined, parked_wake_kind: undefined }));
      expect(await s.waits()).toEqual([NOW, null]);
    });
  }
});

describe("when a session's queue started waiting", () => {
  test("the first machine message stamps it, and later ones do not move it", async () => {
    const s = await setup();
    await s.send(NOW);
    await s.send(NOW + MIN);
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("a person's message joining a queue of machine messages is stamped on its own", async () => {
    const s = await setup();
    await s.send(NOW);
    await s.send(NOW + MIN, true);
    await s.send(NOW + 2 * MIN, true);
    expect(await s.waits()).toEqual([NOW, NOW + MIN]);
  });

  test("a delivery moves each on to the next message still waiting", async () => {
    const s = await setup();
    const first = await s.send(NOW);
    const person = await s.send(NOW + MIN, true);
    await s.send(NOW + 2 * MIN);
    await s.settle(first);
    expect(await s.waits()).toEqual([NOW + MIN, NOW + MIN]);
    await s.settle(person);
    expect(await s.waits()).toEqual([NOW + 2 * MIN, null]);
  });

  test("a message handed to the machine and not confirmed still waits", async () => {
    const s = await setup();
    const id = await s.send(NOW);
    await s.settle(id, "injected");
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("a person who cancels their message no longer waits", async () => {
    const s = await setup();
    await s.send(NOW);
    const person = await s.send(NOW + MIN, true);
    await s.settle(person, "cancelled");
    expect(await s.waits()).toEqual([NOW, null]);
  });

  test("the flag coming down clears both", async () => {
    const s = await setup();
    await s.send(NOW, true);
    await s.flag(false);
    expect(await s.waits()).toEqual([null, null]);
  });

  test("a queue from before the fields is stamped by its next send", async () => {
    const s = await setup({ has_pending_messages: true });
    await s.t.run(async (ctx: any) => {
      await ctx.db.insert("pending_messages", s.row(NOW, false));
      await ctx.db.insert("pending_messages", s.row(NOW + MIN, true));
    });
    await s.send(NOW + 2 * MIN);
    expect(await s.waits()).toEqual([NOW, NOW + MIN]);
  });

  test("a write that says nothing of the queue leaves both alone", async () => {
    const s = await setup();
    await s.send(NOW, true);
    await s.write((db) => db.patch(s.conv, { title: "Renamed" }));
    expect(await s.waits()).toEqual([NOW, NOW]);
  });
});

describe("a delayed send reaches its target before its warning reaches the sender", () => {
  async function delayed() {
    const s = await setup({ owner_device_id: "desk" });
    const ids = await s.write(async (db) => {
      const target = await db.insert("conversations", {
        user_id: s.user, agent_type: "claude_code", started_at: NOW, updated_at: NOW, status: "active", message_count: 0,
      });
      const id = await db.insert("pending_messages", { ...s.row(NOW, false), conversation_id: target, from_conversation_id: s.conv });
      await notifyStuckSend({ db }, await db.get(id), "offline", NOW + 60 * MIN);
      return { id, notice: (await db.get(id)).sender_notice_id };
    });
    return { ...s, ...ids };
  }

  test("the transcript echo withdraws the queued notice and clears the sender's wait", async () => {
    const s = await delayed();
    await s.write(async (db) => {
      expect((await db.get(s.notice)).status).toBe("pending");
      await markPendingDelivered({ db }, await db.get(s.id));
      expect((await db.get(s.notice)).status).toBe("cancelled");
      expect((await db.get(s.conv)).has_pending_messages).toBe(false);
    });
    expect(await s.waits()).toEqual([null, null]);
  });

  test("a direct delivery ack leaves the next human message at the front", async () => {
    const s = await delayed();
    const next = await s.send(NOW + 90 * MIN, true);
    await s.settle(s.id);
    expect(await s.waits()).toEqual([NOW + 90 * MIN, NOW + 90 * MIN]);
    await s.write(async (db) => {
      expect((await db.get(next)).status).toBe("pending");
      expect((await db.get(s.conv)).has_pending_messages).toBe(true);
    });
  });

  test("a stalled resume cannot paste or retry the obsolete warning", async () => {
    const s = await delayed();
    await s.write(async (db) => {
      expect(await claimPendingMessageForDaemon({ db }, s.notice, s.user, "desk")).not.toBeNull();
      await db.patch(s.notice, { status: "injected" });
      await db.patch(s.id, { status: "delivered" });
      expect(await claimPendingMessageForDaemon({ db }, s.notice, s.user, "desk", s.conv, "paste")).toBeNull();
      expect(await patchPendingMessageStatus({ db }, await db.get(s.notice), { status: "pending" })).toBe(false);
    });
  });

  test("a notice already handed to the sender keeps its own acknowledgement", async () => {
    const s = await delayed();
    await s.write((db) => db.patch(s.notice, { status: "injected", paste_verified_at: NOW }));
    await s.settle(s.id);
    await s.write(async (db) => expect((await db.get(s.notice)).status).toBe("injected"));
  });

  // ct-118693: the withdrawn notice may be the row a sign-in screen held.
  test("withdrawing a notice held on a screen clears the sender's hold, and leaves another's", async () => {
    for (const other of [false, true]) {
      const s = await delayed();
      const held = { delivery_disposition_reason: "agy is signed out", delivery_hold_screen: "Select login method:" };
      await s.write((db) => db.patch(s.notice, { status: "pending", ...held }));
      if (other) {
        const next = await s.send(NOW + 90 * MIN, true);
        await s.write((db) => db.patch(next, { status: "pending", ...held, delivery_disposition_reason: "a dialog is open" }));
      }
      const reason = () => s.t.run(async (ctx: any) => (await ctx.db.get(s.conv)).send_held ?? null);
      expect(await reason()).not.toBeNull();
      await s.settle(s.id);
      expect(await reason()).toBe(other ? "a dialog is open" : null);
    }
  });
});

// ct-118693: the inbox reads why a message is held off the conversation.
describe("send_held says why a queued message waits on a terminal screen", () => {
  const SIGN_IN = "agy is signed out on this machine (Test Box): run `agy login` there, then restart the session";
  const hold = (s: any, id: any, reason = SIGN_IN, screen: string | null = "Select login method:") =>
    s.write((db: any) => db.patch(id, { status: "pending", claimed_at: undefined, paste_verified_at: undefined, delivery_disposition_reason: reason, delivery_hold_screen: screen ?? undefined }));
  const held = (s: any) => s.t.run(async (ctx: any) => (await ctx.db.get(s.conv)).send_held ?? null);

  test("set by the first hold, and steady through each later look", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    expect(await held(s)).toBeNull();
    await hold(s, id);
    expect(await held(s)).toBe(SIGN_IN);
    // Each retry claims the row and marks it injected before it reads the pane.
    await s.write((db) => db.patch(id, { claimed_at: NOW }));
    await s.settle(id, "injected");
    expect(await held(s)).toBe(SIGN_IN);
    await hold(s, id);
    expect(await held(s)).toBe(SIGN_IN);
  });

  test("cleared by a paste the pane took, a delivery, a cancel, a retry past it and an emptied queue", async () => {
    const release: Array<(s: any, id: any) => Promise<any>> = [
      (s, id) => s.write((db: any) => db.patch(id, { status: "injected", paste_verified_at: NOW })),
      (s, id) => s.settle(id, "delivered"),
      (s, id) => s.settle(id, "cancelled"),
      (s, id) => s.write((db: any) => db.patch(id, { status: "pending", delivery_disposition_reason: undefined, delivery_hold_screen: undefined, delivery_force: true })),
      // The healer drops a hold whose pane is gone without touching the status.
      (s, id) => s.write((db: any) => db.patch(id, { delivery_disposition_reason: undefined, delivery_hold_screen: undefined })),
      (s) => s.flag(false),
    ];
    for (const let_go of release) {
      const s = await setup();
      const id = await s.send(NOW);
      await hold(s, id);
      await let_go(s, id);
      expect(await held(s)).toBeNull();
    }
  });

  test("one held row let go leaves the other's reason", async () => {
    const s = await setup();
    const [a, b] = [await s.send(NOW), await s.send(NOW + 1)];
    await hold(s, a);
    await hold(s, b);
    await s.settle(a, "cancelled");
    expect(await held(s)).toBe(SIGN_IN);
  });

  test("a hold with no screen is not the terminal's, and an unreadable screen counts from the second look", async () => {
    const s = await setup();
    const id = await s.send(NOW);
    await hold(s, id, "waiting for the agent's turn to end", null);
    expect(await held(s)).toBeNull();
    const UNREADABLE = "the terminal shows a screen Codecast can't read";
    await hold(s, id, UNREADABLE);
    expect(await held(s)).toBeNull();
    await s.settle(id, "injected");
    expect(await held(s)).toBeNull();
    await hold(s, id, UNREADABLE);
    expect(await held(s)).toBe(UNREADABLE);
  });
});

// Why the machine holds the queue, for the inbox (ct-119865): the reason of the
// message that has waited longest, for as long as it is held.
describe("a hold with no screen names its cause on the conversation", () => {
  const HOLD = "antigravity is not installed on this machine; start the conversation again to send it";
  const reasonOf = (s: Awaited<ReturnType<typeof setup>>) => s.t.run(async (ctx: any) => (await ctx.db.get(s.conv)).pending_hold_reason ?? null);
  const hold = (s: Awaited<ReturnType<typeof setup>>, id: any, reason: string | undefined) =>
    s.write((db) => db.patch(id, { status: "pending", delivery_disposition_reason: reason }));

  test("a held message names it, and its delivery clears it", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    expect(await reasonOf(s)).toBeNull();
    await hold(s, id, HOLD);
    expect(await reasonOf(s)).toBe(HOLD);
    await s.settle(id);
    await s.flag(false);
    expect(await reasonOf(s)).toBeNull();
  });

  test("a later message's reason does not replace the oldest one's, and takes over once that is gone", async () => {
    const s = await setup();
    const first = await s.send(NOW, true);
    const second = await s.send(NOW + MIN, true);
    await hold(s, first, HOLD);
    await hold(s, second, "this machine's disk is full");
    expect(await reasonOf(s)).toBe(HOLD);
    await s.settle(first);
    expect(await reasonOf(s)).toBe("this machine's disk is full");
  });

  test("a message typed in at last, or whose hold was dropped, names nothing", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    await hold(s, id, HOLD);
    await s.write((db) => db.patch(id, { delivery_disposition_reason: undefined }));
    expect(await reasonOf(s)).toBeNull();
    await hold(s, id, HOLD);
    await s.write((db) => db.patch(id, { status: "injected", paste_verified_at: NOW + MIN }));
    expect(await reasonOf(s)).toBeNull();
  });

  test("a session has one of the two fields: a screen to answer comes first", async () => {
    const s = await setup();
    const both = () => s.t.run(async (ctx: any) => { const c = await ctx.db.get(s.conv); return [c.send_held ?? null, c.pending_hold_reason ?? null]; });
    const first = await s.send(NOW, true);
    const second = await s.send(NOW + MIN, true);
    await hold(s, first, HOLD);
    await s.write((db) => db.patch(second, { status: "pending", delivery_disposition_reason: "agy is signed out", delivery_hold_screen: "Select login method:" }));
    expect(await both()).toEqual(["agy is signed out", null]);
    await s.settle(second);
    expect(await both()).toEqual([null, HOLD]);
  });

  test("the same hold written again writes nothing on the conversation", async () => {
    const s = await setup();
    const id = await s.send(NOW, true);
    await hold(s, id, HOLD);
    const patched: string[] = [];
    await s.t.run(async (ctx: any) => {
      const db = makeQueueWaitDb({ ...ctx.db, get: ctx.db.get.bind(ctx.db), query: ctx.db.query.bind(ctx.db), patch: (x: any, f: any) => { patched.push(String(x)); return ctx.db.patch(x, f); } }, ctx.db);
      await db.patch(id, { status: "pending", delivery_disposition_reason: HOLD });
    });
    expect(patched).toEqual([String(id)]);
  });
});
