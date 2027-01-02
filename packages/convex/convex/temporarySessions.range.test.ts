// The range readForPress returns when a window names the oldest row it shows (`from`): every row from there up to the newest page, from
// the same read, so Delete now compares the window along its whole length and not only its newest 200 rows (store/temporaryReview
// judgeRead). Each case is a way the range could be wrong: it starts at a row and not at a time (rows of one time that come before the
// named row are older, not missing), it names a row the server no longer holds, and it has a budget of its own that never throws.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { MAX_RANGE_ROWS, PRESS_PAGE_ROWS } from "./lib/temporaryTail";
import { setup, temporary, type World } from "./temporarySessions.testkit";

const T = Date.now() - 3_600_000;
const rows = (n: number, at: (i: number) => number, content = (i: number) => `row ${i}`) => Array.from({ length: n }, (_, i) => ({ message_uuid: `r${i}`, role: "assistant", content: content(i), timestamp: at(i) }));
async function session(messages: any[]) {
  const w = await setup();
  const conv = await temporary(w, 10 * 60_000, { message_count: 0, updated_at: T + 1_000_000 });
  for (let i = 0; i < messages.length; i += 25) await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: messages.slice(i, i + 25) } as any);
  const stored: any[] = await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
  return { w, conv, stored };
}
const read = (w: World, conv: unknown, from?: { id: string; timestamp: number }) => w.as(w.me).query(api.sessionDelete.readForPress, { conversation_id: String(conv), ...(from ? { from } : {}) }) as Promise<any>;
const at = (m: any) => ({ id: String(m._id), timestamp: m.timestamp });
const ids = (xs: any[]) => xs.map((m) => String(m._id));

describe("readForPress with the oldest row a window shows", () => {
  test("a window that names no row gets no range (an older client)", async () => {
    const { w, conv } = await session(rows(5, (i) => T + i));
    expect((await read(w, conv)).range).toBeUndefined();
  });

  test("the oldest row is in the page: the range is empty and whole", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + 50, (i) => T + i * 1000));
    const r = await read(w, conv, at(stored[60]));
    expect(r.page).toHaveLength(PRESS_PAGE_ROWS);
    expect(r.range).toEqual({ rows: [], complete: true, older: true, from: stored[60].timestamp });
  });

  test("a row behind the page: the range holds every row from it up to the page, oldest first, and has_more_above is true", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + 50, (i) => T + i * 1000));
    const r = await read(w, conv, at(stored[10]));
    // stored is oldest first: the page is stored[50..250), the range stored[10..50).
    expect(ids(r.page)).toEqual(ids(stored.slice(50)));
    expect(ids(r.range.rows)).toEqual(ids(stored.slice(10, 50)));
    expect(r.range.complete).toBe(true);
    expect(r.has_more_above).toBe(true);
  });

  test("rows of one time: the range starts at the named row, so the rows of that time before it are older and not in it, and the page's own first row is a range of none", async () => {
    // Ten rows share one time, and the page begins in the middle of them.
    const { w, conv, stored } = await session([...rows(PRESS_PAGE_ROWS - 5, (i) => T + 100_000 + i), ...Array.from({ length: 10 }, (_, i) => ({ message_uuid: `s${i}`, role: "assistant", content: `same ${i}`, timestamp: T + 50_000 }))]);
    const order = stored.filter((m) => m.timestamp === T + 50_000);
    expect(order).toHaveLength(10);
    const first = (await read(w, conv, at(stored[stored.length - PRESS_PAGE_ROWS]))).page[0];
    expect(first.timestamp).toBe(T + 50_000);
    // Named by the page's first row: nothing between it and the page. Named by an older row of that time: only the rows from it on.
    expect((await read(w, conv, at(first))).range).toMatchObject({ rows: [], complete: true });
    const before = order.slice(0, order.findIndex((m) => m._id === first._id));
    expect(before.length).toBeGreaterThan(0);
    const named = before[before.length - 1];
    const r = await read(w, conv, at(named));
    expect(ids(r.range.rows)).toEqual([String(named._id)]);
    // A window that names the OLDEST of the ten gets exactly the rows of that time that precede the page, never rows before it.
    expect(ids((await read(w, conv, at(order[0]))).range.rows)).toEqual(ids(before));
  });

  test("a row the server no longer holds (deleted, or a local id it never had): the range starts at its time", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + 30, (i) => T + i * 1000));
    const gone = stored[5];
    await w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: [gone.message_uuid] } as any);
    const r = await read(w, conv, at(gone));
    expect(ids(r.range.rows)).toEqual(ids(stored.slice(6, 30)));
    expect(r.range.complete).toBe(true);
    const local = await read(w, conv, { id: "local-1", timestamp: stored[12].timestamp });
    expect(ids(local.range.rows)).toEqual(ids(stored.slice(12, 30)));
    // A row of another session is not this session's row: its time is all that is used.
    const other = await temporary(w, 10 * 60_000, { message_count: 0 });
    await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: other, messages: rows(3, (i) => T + i) } as any);
    const foreignRow: any = await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", other)).first());
    const foreign = await read(w, conv, { id: String(foreignRow._id), timestamp: stored[20].timestamp });
    expect(ids(foreign.range.rows)).toEqual(ids(stored.slice(20, 30)));
  });

  test("a window that reaches further back than the budget is told the range was not read, with no rows and no exception", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + MAX_RANGE_ROWS + 200, (i) => T + i * 1000));
    const r = await read(w, conv, at(stored[0]));
    expect(r.range).toMatchObject({ rows: [], complete: false });
    expect(r.page).toHaveLength(PRESS_PAGE_ROWS);
    expect(r.has_more_above).toBe(true);
    // Just inside the budget it is read whole.
    const inside = await read(w, conv, at(stored[stored.length - PRESS_PAGE_ROWS - MAX_RANGE_ROWS]));
    expect(inside.range.complete).toBe(true);
    expect(inside.range.rows).toHaveLength(MAX_RANGE_ROWS);
  });

  test("rows that weigh a lot end the range at its text budget, not at its row count", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + 60, (i) => T + i * 1000, (i) => (i < 40 ? "z".repeat(60_000) : `row ${i}`)));
    const r = await read(w, conv, at(stored[0]));
    expect(r.range).toMatchObject({ rows: [], complete: false });
    expect((await read(w, conv, at(stored[45]))).range.complete).toBe(true);
  });

  test("a session that cannot be signed (more rows in its last minutes than a press signs) says the range was not read when it ended before the named row, and gives it when it did not", async () => {
    // 900 rows inside the margin of the newest: the read ends at MAX_SIGNED_ROWS, behind the page.
    const { w, conv, stored } = await session(rows(900, (i) => T + 900_000 + i * 100));
    const short = await read(w, conv, at(stored[10]));
    expect(short.tail_signature).toBeNull();
    expect(short.range).toMatchObject({ rows: [], complete: false });
    const whole = await read(w, conv, at(stored[500]));
    expect(whole.tail_signature).toBeNull();
    expect(whole.range.complete).toBe(true);
    expect(ids(whole.range.rows)).toEqual(ids(stored.slice(500, 900 - PRESS_PAGE_ROWS)));
  });

  test("a row the server no longer holds ends the read at its time: the rows older than it are neither read nor given, however many there are", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + MAX_RANGE_ROWS + 100, (i) => T + i * 1000));
    const from = stored.length - PRESS_PAGE_ROWS - 20;
    const r = await read(w, conv, { id: "local-2", timestamp: stored[from].timestamp });
    expect(r.range.complete).toBe(true);
    expect(ids(r.range.rows)).toEqual(ids(stored.slice(from, from + 20)));
  });

  test("rows older than a named row the server no longer holds are not given, though the signature reads them", async () => {
    // 400 rows inside the margin: all are signed, so the read goes on past the named time.
    const { w, conv, stored } = await session(rows(400, (i) => T + 990_000 + i * 10));
    const r = await read(w, conv, { id: "local-3", timestamp: stored[150].timestamp });
    expect(r.tail_signature).not.toBeNull();
    expect(ids(r.range.rows)).toEqual(ids(stored.slice(150, 200)));
  });

  // The window said nothing lay above its oldest row and a message dated before every row it loaded landed after it did: the read
  // returns only the rows from the window's oldest on, so without this flag it looks like a window that shows the whole session.
  test("older says whether a row of the session lies before the named one", async () => {
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS + 50, (i) => T + i * 1000));
    // The oldest row of the session: nothing before it, whether it is named by its row or by its time (a row the server does not hold).
    expect((await read(w, conv, at(stored[0]))).range.older).toBe(false);
    expect((await read(w, conv, { id: "local-0", timestamp: stored[0].timestamp })).range.older).toBe(false);
    // A row in the page, and one behind it, with older rows before them.
    expect((await read(w, conv, at(stored[100]))).range.older).toBe(true);
    expect((await read(w, conv, at(stored[10]))).range.older).toBe(true);
    expect((await read(w, conv, { id: "local-1", timestamp: stored[30].timestamp })).range.older).toBe(true);
    // The budget ended the read before the named row: rows lie before it, whatever was read.
    const far = await session(rows(PRESS_PAGE_ROWS + MAX_RANGE_ROWS + 200, (i) => T + i * 1000));
    expect((await read(far.w, far.conv, at(far.stored[0]))).range).toMatchObject({ complete: false, older: true });
  });

  test("a message dated before every row a window loaded is told by older, though the rows from the window's oldest on match", async () => {
    // 200 rows all on screen, and one more lands before the first (a slow clock, a late upload).
    const { w, conv, stored } = await session(rows(PRESS_PAGE_ROWS, (i) => T + 10_000 + i * 1000));
    const first = stored[0];
    expect((await read(w, conv, at(first))).range).toMatchObject({ rows: [], complete: true, older: false });
    await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: "late", role: "assistant", content: "late", timestamp: T }] } as any);
    const r = await read(w, conv, at(first));
    expect(ids(r.page)).toEqual(ids(stored));
    expect(r.range).toMatchObject({ rows: [], complete: true, older: true });
    expect(r.has_more_above).toBe(true);
  });

  test("rows of one time before the named one are older too", async () => {
    const { w, conv, stored } = await session(rows(10, () => T + 5_000));
    const order = stored.filter((m) => m.timestamp === T + 5_000);
    expect((await read(w, conv, at(order[0]))).range.older).toBe(false);
    expect((await read(w, conv, at(order[3]))).range.older).toBe(true);
  });
});

// Only the owner deletes, so only the owner is answered: the read hands back up to a thousand rows behind the page for any `from`, and a
// reader of a share link would get rows no other read gives them (their senders as the owner reads them, an email).
describe("readForPress is answered only to the owner", () => {
  const SENDER = "real.surname@x.dev";
  async function shared() {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0, updated_at: T + 1_000_000 });
    const sender = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Real Surname", email: SENDER } as any));
    const ids: string[] = await w.t.run(async (ctx: any) => {
      const out: string[] = [];
      for (let i = 0; i < PRESS_PAGE_ROWS + 20; i++) out.push(String(await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: `from ${SENDER} ${i}`, timestamp: T + i * 1000, message_uuid: `s${i}`, from_user_id: sender })));
      return out;
    });
    await w.t.run((ctx: any) => ctx.db.patch(conv, { share_token: "tok", is_private: false }));
    return { w, conv, ids, sender };
  }
  const from = (id: string) => ({ id, timestamp: T });
  test("a signed out reader of a share link, a signed in one and a teammate get nothing, whatever they name", async () => {
    const { w, conv, ids } = await shared();
    const args = { conversation_id: String(conv), share_token: "tok", from: from(ids[0]) };
    expect(await w.t.query(api.sessionDelete.readForPress, args)).toBeNull();
    expect(await w.t.query(api.sessionDelete.readForPress, { ...args, from: { id: "x", timestamp: 0 } })).toBeNull();
    expect(await w.as(w.mate).query(api.sessionDelete.readForPress, args)).toBeNull();
    expect(await w.as(w.mate).query(api.sessionDelete.readForPress, { conversation_id: String(conv), from: from(ids[0]) })).toBeNull();
  });
  test("the owner gets the page and the range through one function: a row has its sender's name whichever half it is in", async () => {
    const { w, conv, ids } = await shared();
    const r: any = await w.as(w.me).query(api.sessionDelete.readForPress, { conversation_id: String(conv), from: from(ids[2]) });
    expect(r.range.rows.length).toBeGreaterThan(0);
    for (const m of [...r.page, ...r.range.rows]) expect(m.sender_name).toBe("Real Surname");
  });
});
