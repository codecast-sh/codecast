// A random search over Delete now alone. A window reads the end of the session once for its press (store/temporaryReview: the newest
// page, with the count, the transcript revision and the server's signature, and the rows from the oldest row the window shows up to that
// page), compares them with the rows it shows (store/temporaryReview judgeRead), and sends the press that names those three values, while
// the session changes under it: messages dated ahead by a fast clock (so the live tail never
// brings what lands below the newest row), edits that keep their length, add an image or a thinking block, rows deleted by uuid, edits
// to rows far behind the head, a count repaired in place, bursts of rows, reads whose answer arrives after more writes landed, and
// presses that arrive late and in any order. After every Delete now the server accepted, the oracle looks at the session as it was then:
// every row the server held from the oldest row the window showed (the first of them in the server's own order, which is not always the
// window's: a page added later lands below the rows of its time already there; or the start of the newest page, when that is older) up
// had been on screen with that content when the window made the press, however many rows that is (some windows hold more than a page,
// some hold rows loaded long ago, some lack rows that landed behind the newest 200), a window that said nothing is above its oldest row
// held EVERY row the session had (a message dated before the first one it loaded can land after it did), and the count and the revision
// the press named were the session's own.
//
// The oracle never trusts the review: it compares what the window showed (read from the real store, apart from the review's read) with
// the rows the server has at the accept. To see the search find something, take out the review's comparison (store/temporaryReview:
// `judgeRead`'s range lines), the `older` line of `judgeRead` (store/temporaryReview), the choice of the oldest row (`oldestHeldRow`: name
// the window's first row instead), or one of the three values from `messagesSame` (lib/temporaryPress); a search that cannot fail proves
// nothing.
// Run: cd packages/convex && bun test convex/temporarySessions.review.generated.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { contentOf, written } from "@codecast/shared/contracts/temporaryReview";
import { judgeRead, oldestHeldRow, putNewestPage } from "../../web/store/temporaryReview";
import { useInboxStore } from "../../web/store/inboxStore";
import { MAX_SIGNED_ROWS, PRESS_PAGE_ROWS } from "./lib/temporaryTail";
import { convOf, setup, temporary } from "./temporarySessions.testkit";

const RUNS = Number(process.env.REVIEW_RUNS ?? 2000);
const stats = { runs: 0, loadedAll: 0, replaced: 0, added: 0, beyondPage: 0, accepted: 0, refused: 0, loaded: 0, burstRefused: 0, late: 0, ahead: 0, edits: 0, deletes: 0, wide: 0, tied: 0, splitEdits: 0, before: 0, olderReplaced: 0, tieAdded: 0 };
const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

type Press = { window: string; seq: number; rev: number | null; messages: number; transcript: number; tail: string; shown: Record<string, string>; shownAt: Record<string, number>; above: boolean };

async function run(seed: number) {
  const rand = rng(seed * 7919);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const w = await setup();
  const conv = await temporary(w, 10 * 60_000);
  const cid = String(conv);
  const wide = seed % 40 === 0;
  // Some wide sessions hold rows behind the page that are still signed (a few more than a page), and some more than a press signs.
  const wideRows = seed % 80 === 0 ? MAX_SIGNED_ROWS + 10 : 210;
  if (wide) stats.wide++;
  // Some sessions hold more rows than a page, spaced apart, so the window can show rows behind the newest page.
  const big = !wide && seed % 4 === 0;
  // Some sessions hold a little more than a page, in groups of rows with one time and all within two minutes of the newest, so the newest
  // page begins in the middle of a group, a row that leaves or lands moves where it begins, and an edit to a row there is the signature's.
  const tied = !wide && !big && seed % 8 === 2;
  if (tied) stats.tied++;
  const query = (fn: any, args: any) => w.as(w.me).query(fn, { conversation_id: cid, ...args });
  const send = (p: Press) => { const { shown, ...press } = p; return w.as(w.me).mutation(api.dispatch.dispatch, { action: "deleteTemporaryNow", args: [cid], result: { press } } as any) as Promise<any>; };
  const all = () => w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect()) as Promise<any[]>;
  let n = 0;
  const base = Date.now();
  // A fast clock dates a message ahead; the real time stays near `base`, and every later message lands below it or above it.
  const skews = [0, 0, 0, 10 * 60_000, 3 * 3_600_000];
  let clock = base;
  const say = (uuid: string, content: string, over: Record<string, unknown> = {}) => {
    const skew = !tied && rand() < 0.3 ? pick(skews) : 0;
    if (skew) stats.ahead++;
    return w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: uuid, role: "assistant", content, timestamp: (clock += 1 + Math.floor(rand() * 400)) + skew, ...over }] } as any);
  };
  const live: string[] = [];
  const add = async () => { const id = `m${++n}`; await say(id, "x".repeat(1 + Math.floor(rand() * 4))); live.push(id); };
  const rowOf = async (uuid: string) => (await all()).find((m: any) => m.message_uuid === uuid);
  async function write() {
    const what = tied ? pick(["add", "add", "drop", "drop", "edit", "edit", "editSame", "behind"] as const) : pick(["add", "add", "add", "edit", "editSame", "image", "thinking", "drop", "old", "recount", "burst", "behind", "behind", "before"] as const);
    if (what === "add" || !live.length) return add();
    // A message dated before the first row of the session (a slow clock, a late upload): the window that loaded every row never sees it.
    if (what === "before") { const id = `m${++n}`; const first = Math.min(...(await all()).map((m: any) => m.timestamp)); stats.before++; await say(id, "before", { timestamp: first - 1 - Math.floor(rand() * 500) }); live.push(id); return; }
    // A late row dated at (or just after) the time of one already there: it lands behind the newest page when the session is long, and beside rows of its own time.
    if (what === "behind") { const id = `m${++n}`; const at = (await rowOf(pick(live)))?.timestamp ?? clock; await say(id, "late", { timestamp: at }); live.push(id); return; }
    if (what === "burst") { for (let i = 0; i < 1 + Math.floor(rand() * 4); i++) await add(); return; }
    if (what === "drop") { stats.deletes++; const id = live.splice(Math.floor(rand() * live.length), 1)[0]; return w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: [id] } as any); }
    if (what === "recount") return w.t.run(async (ctx: any) => ctx.db.patch(conv, { message_count: ((await ctx.db.get(conv))?.message_count ?? 0) + (rand() < 0.5 ? 1 : -1) }));
    stats.edits++;
    // "old": the oldest row, far behind the head when the session is long (the revision's edit), else in the margin (the signature's).
    const near = tied && rand() < 0.7 ? (await all()).sort((a: any, b: any) => a.timestamp - b.timestamp || a._creationTime - b._creationTime) : null;
    // A row the window holds below the rows of its time (placed there by a page added later) is the server's first of them: the one the
    // window does not name as its oldest when it names its own first row.
    const f0 = msgs.find((m) => !written(m)), placed = oldestHeldRow(msgs);
    const split = tied && f0 && placed && f0._id !== placed._id && rand() < 0.8 ? placed.message_uuid : null;
    if (split) stats.splitEdits++;
    const id = what === "old" ? live[0] : split ?? (near ? String(near[Math.max(0, near.length - PRESS_PAGE_ROWS - 1 - Math.floor(rand() * 8))].message_uuid) : pick(live));
    const m = await rowOf(id);
    if (!m) return;
    const patch = what === "image" ? { images: [{ media_type: "image/png", storage_id: await w.t.run((ctx: any) => ctx.storage.store(new Blob([`i${++n}`]))) }] }
      : what === "thinking" ? { thinking: `t${++n}` }
      : what === "editSame" ? { content: String.fromCharCode(97 + (n++ % 26)).repeat(m.content.length) }
      : { content: m.content + "+" };
    // Through the mutation that edits in place (the margin rule lives there), as the daemon's resync does.
    return w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: id, role: "assistant", timestamp: m.timestamp, ...{ content: m.content }, ...patch }] } as any);
  }

  // The window, in the real store, as the hook feeds it: the newest page when it opens, then only the tail past the newest row it held.
  let msgs: any[] = [];
  let pag: any;
  let anchor = 0;
  async function inWindow<T>(fn: () => Promise<T>): Promise<T> {
    useInboxStore.setState({ messages: { [cid]: msgs }, pagination: pag ? { [cid]: pag } : {} } as any);
    try { return await fn(); } finally { msgs = useInboxStore.getState().messages[cid] ?? []; pag = useInboxStore.getState().pagination[cid]; }
  }
  // Whether the window says rows lie above its oldest (its "load older"): what the hook hands the review.
  const above = () => pag?.hasMoreAbove ?? false;
  const snapshot = () => inWindow(async () => {
    const res: any = await query(api.conversations.listMessages, { paginationOpts: { numItems: 200, cursor: null } });
    const page = [...(res?.page ?? [])].reverse();
    useInboxStore.getState().setMessages(cid, page, { hasMoreAbove: !res?.isDone, initialized: true });
    anchor = page.length ? page[page.length - 1].timestamp - 1 : 0;
  });
  const tail = () => inWindow(async () => {
    const res: any = await query(api.conversations.listMessagesTail, { after_timestamp: anchor });
    if (res) useInboxStore.getState().applyTailMessages(cid, anchor, res.messages ?? [], res.last_timestamp ?? null);
  });
  // A window that loaded everything the server holds (a person who paged up), or the rows a long visit kept.
  const loadAll = () => inWindow(async () => {
    const res: any = await query(api.conversations.listMessages, { paginationOpts: { numItems: 1000, cursor: null } });
    const rowsAll = [...(res?.page ?? [])].reverse();
    useInboxStore.getState().setMessages(cid, rowsAll, { hasMoreAbove: !res?.isDone, initialized: true });
    anchor = rowsAll.length ? rowsAll[rowsAll.length - 1].timestamp - 1 : 0;
    stats.loadedAll++;
  });
  const sync = async () => { if (!msgs.length) await snapshot(); else await tail(); };
  const said = (rows: readonly any[]) => Object.fromEntries(rows.map((m) => [String(m._id), contentOf(m)]));
  const saidAt = (rows: readonly any[]) => Object.fromEntries(rows.map((m) => [String(m._id), m.timestamp as number]));

  const bulk = big || tied;
  for (let i = 0; i < (big ? 215 + Math.floor(rand() * 60) : tied ? 203 + Math.floor(rand() * 12) : 3 + Math.floor(rand() * 4)); i++) {
    if (bulk) { const id = `m${++n}`; const at = big ? (clock += 1000) : i % 10 === 0 ? (clock += 50) : clock; await w.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "x", timestamp: at, message_uuid: id })); live.push(id); } else await add();
  }
  if (bulk) await w.t.run(async (ctx: any) => ctx.db.patch(conv, { message_count: n, updated_at: clock }));
  if (wide) {
    // More rows inside two minutes than a page holds, written the way a burst is, some of them edited later.
    await w.t.run(async (ctx: any) => { for (let i = 0; i < wideRows; i++) await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: `w${i}`, timestamp: clock + i, message_uuid: `w${i}` }); await ctx.db.patch(conv, { message_count: (await ctx.db.get(conv)).message_count + 210, updated_at: clock + 210 }); });
    for (let i = 0; i < wideRows; i++) live.push(`w${i}`);
  }
  await sync();

  const pending: Press[] = [];
  let seq = 0;
  let accepted = false;
  const deliver = async (p: Press) => {
    const before = await convOf(w.t, conv);
    // The newest page is what the window must have seen; older rows are held by the revision (an edit) and the count (a delete).
    // Every row from the oldest the window showed, in the server's own order (or the start of the newest page, if older): the whole
    // loaded range. A row the server no longer holds stands for its time.
    const order = (await all()).sort((a, b) => a.timestamp - b.timestamp || a._creationTime - b._creationTime);
    let startAt = order.findIndex((m) => String(m._id) in p.shown);
    if (startAt < 0) { const tmin = Math.min(...Object.values(p.shownAt)); startAt = order.findIndex((m) => m.timestamp >= tmin); }
    if (startAt < 0) startAt = order.length;
    const held = order.slice(Math.max(0, Math.min(startAt, order.length - PRESS_PAGE_ROWS)));
    const answer = await send(p);
    if (answer.status !== "expired" || answer.replay) { stats.refused++; if (answer.burst) stats.burstRefused++; return; }
    stats.accepted++;
    accepted = true;
    // What the window showed when it pressed is every row the server held now, with the content it holds now...
    expect(said(held)).toEqual(Object.fromEntries(Object.entries(p.shown).filter(([id]) => held.some((m) => String(m._id) === id))));
    // ...a window that said nothing lay above its oldest row held every row the session had...
    if (!p.above) expect(said(order)).toEqual(Object.fromEntries(Object.entries(p.shown).filter(([id]) => order.some((m) => String(m._id) === id))));
    // ...and the count and the revision it named are the session's own.
    expect(p.messages).toBe(before?.message_count ?? 0);
    expect(p.transcript).toBe(before?.transcript_revision ?? 0);
  };

  // The review: one read, then (a late answer) more writes and syncs may land before the window compares it. True when it queued a press.
  async function review(): Promise<boolean> {
    // The oldest row the window shows, as the hook names it (the server's first of the rows of the oldest time).
    const first = oldestHeldRow(msgs);
    const read: any = await query(api.sessionDelete.readForPress, first ? { from: { id: String(first._id), timestamp: first.timestamp } } : {});
    const oldest = first ? { id: String(first._id), at: first.timestamp } : null;
    if (rand() < 0.4) { stats.late++; for (let i = 0; i < 1 + Math.floor(rand() * 3); i++) { if (rand() < 0.6) await write(); else await sync(); } }
    const verdict = judgeRead(msgs, read, above());
    if (verdict !== "same") {
      stats.loaded++; stats[verdict === "add" ? "added" : "replaced"]++;
      if (verdict === "replace" && read.range?.older && !above() && judgeRead(msgs, read, true) !== "replace") stats.olderReplaced++;
      if (tied && verdict === "add") stats.tieAdded++;
      await inWindow(async () => putNewestPage(cid, read, verdict === "add"));
      return false;
    }
    if (oldest && read.page.length && oldest.at < read.page[0].timestamp) stats.beyondPage++;
    if (read.tail_signature === null) { stats.burstRefused++; return false; }
    pending.push({ window: `w${seed}`, seq: ++seq, rev: (await w.t.run((ctx: any) => ctx.db.query("temporary_sessions").first()))?.rev ?? 1, messages: read.message_count, transcript: read.transcript_revision, tail: read.tail_signature, at: Date.now(), shown: said(msgs.filter((m) => !m._isOptimistic)), shownAt: saidAt(msgs.filter((m) => !m._isOptimistic)), above: above() });
    return true;
  }

  // Half of the sessions with groups of rows of one time begin the way the case goes: a row leaves the newest page, so the page reaches back
  // into the group the window begins in and a review adds that row below the rows of its time; then rows land and the page no longer
  // reaches it. The window holds a row of its oldest time that its first row does not name.
  if (tied && seed % 16 === 2) {
    const gone = live.splice(live.length - 20 - Math.floor(rand() * 100), 1)[0];
    await w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: [gone] } as any);
    await review();
    for (let i = 0; i < 1 + Math.floor(rand() * 3); i++) await add();
    await sync();
  }

  for (let step = 0; step < 14 && !accepted; step++) {
    const roll = rand();
    if (roll < 0.35) { await write(); continue; }
    if (roll < 0.5) { await sync(); continue; }
    if (roll < 0.55) { await snapshot(); continue; }
    if (roll < 0.6) { await loadAll(); continue; }
    if (roll < 0.88) {
      if (await review()) { if (rand() < 0.5) await deliver(pending.splice(Math.floor(rand() * pending.length), 1)[0]); }
      continue;
    }
    // Presses that were held back arrive late, in any order.
    if (pending.length) await deliver(pending.splice(Math.floor(rand() * pending.length), 1)[0]);
  }
  while (pending.length && !accepted) await deliver(pending.splice(Math.floor(rand() * pending.length), 1)[0]);
  stats.runs++;
}

afterAll(() => {
  // The runs reached the branches the oracle judges: a pass that applied nothing, or refused nothing, proves nothing.
  console.log("review search", JSON.stringify(stats));
  if (RUNS >= 2000) {
    expect(stats.runs).toBe(RUNS);
    expect(stats.accepted).toBeGreaterThan(150);
    expect(stats.refused).toBeGreaterThan(300);
    expect(stats.loaded).toBeGreaterThan(300);
    expect(stats.late).toBeGreaterThan(300);
    expect(stats.ahead).toBeGreaterThan(300);
    expect(stats.edits).toBeGreaterThan(300);
    expect(stats.burstRefused).toBeGreaterThan(0);
    // Windows that show more than a page, and reads that replaced or added to a window.
    expect(stats.loadedAll).toBeGreaterThan(100);
    expect(stats.beyondPage).toBeGreaterThan(50);
    expect(stats.replaced).toBeGreaterThan(15);
    expect(stats.added).toBeGreaterThan(50);
    // Sessions with groups of rows of one time, windows that hold a row of their oldest time out of the server's order and edit it, and a
    // message dated before the first row a window loaded that replaced the window which said nothing was above it.
    expect(stats.tied).toBeGreaterThan(100);
    expect(stats.tieAdded).toBeGreaterThan(100);
    expect(stats.splitEdits).toBeGreaterThan(10);
    expect(stats.before).toBeGreaterThan(100);
    expect(stats.olderReplaced).toBeGreaterThan(50);
  }
});

describe("Delete now never hides a row the person did not see", () => {
  for (let seed = 1; seed <= RUNS; seed++) test(`run ${seed}`, () => run(seed));
});
