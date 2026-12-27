// Two devices press at random against one session while a third place writes to it, with offline spells, answers that never arrive
// (the press goes again), reloads, resends in between and every order of arrival the engine can produce: its sends overtake a retrying
// one (the store's outbox orders by the cells a write touches, and these presses touch none), so any order is allowed here.
// The windows build their presses with the same functions the store does (shared contracts/temporarySessions: heldRev, and for Delete
// now the review of store/temporaryReview: one fresh read of the newest page, compared with the rows the window shows) from a view they
// refresh the way the feed and the message list do: each window keeps its messages in the real store, reads the newest page (a
// snapshot) when it opens or a revision moves, a small read for a count it cannot explain, and otherwise only the tail past the newest
// row it held when it opened, so a message dated below that row (the runs with a clock ahead) never reaches it by itself. Any throw
// fails the run: the world has no refusal a press may expect. What a delete that applied hid is checked against what the person saw:
// every row the server held then was on screen with that content (the review's rule), and the count was the one the press named.
// (The search over Delete now alone, with edits and late answers, is temporarySessions.review.generated.test.ts.)
import { afterAll, describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { heldRev } from "@codecast/shared/contracts/temporarySessions";
import { contentOf } from "@codecast/shared/contracts/temporaryReview";
import { judgeRead, putNewestPage } from "../../web/store/temporaryReview";
import { useInboxStore } from "../../web/store/inboxStore";
import { HOUR, convOf, rowOf, setup, temporary, type World } from "./temporarySessions.testkit";

type P = { window: string; seq: number; rev: number | null; messages?: number | null; transcript?: number | null; tail?: string | null };
type Entry = { id: string; action: string; press: P; told?: "told" | "silent"; held?: Record<string, string> };
type Win = {
  name: string; windowId: string; seq: number; learned?: number; online: boolean; loaded: boolean;
  view: { row?: { phase: string; rev: number } };
  /** The window's messages and their pagination, as the store holds them for this window. */
  msgs: any[]; pag?: any; anchor: number; seenRev: number; snapshotAt?: number;
  queue: Entry[]; lost: Entry[];
};

/** What the runs did, so a pass that exercised nothing fails: every kind of answer and of write happens often enough. */
const SEEDS = 240;
const stats = { unseenRefused: 0, reviewLoaded: 0, snapshots: 0, endedKept: 0, applied: 0, told: 0, silent: 0, deleteApplied: 0, deleteTold: 0, keepNoRow: 0, countFell: 0, grew: 0, fastRows: 0, banners: 0, bannersGone: 0, markAfterKeep: 0, expiredEnd: 0, sameWindowEnd: 0 };

const rng = (seed: number) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const ordinary = (w: World) => w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.me, team_id: w.team, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: 1, updated_at: Date.now() - 3 * HOUR, message_count: 0, status: "active", is_private: true, team_visibility: "private", title: "One-off" })) as Promise<any>;

async function run(seed: number, unmarked: boolean) {
  const rand = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
  const w = await setup();
  const conv = unmarked ? await ordinary(w) : await temporary(w, 10 * 60_000);
  const send = (action: string, p: P) => w.as(w.me).mutation(api.dispatch.dispatch, { action, args: [String(conv)], result: { press: p } } as any) as Promise<any>;
  const ts = (() => { let n = Date.now(); return () => ++n; })();
  const say = (uuid: string, content: string, timestamp = ts()) => w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: uuid, role: "assistant", content, timestamp }] } as any);
  const drop = (uuid: string) => w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: [uuid] } as any);
  const wins: Win[] = ["A", "B"].map((name) => ({ name, windowId: `w-${seed}-${name}-0`, seq: 0, online: true, loaded: true, view: {}, msgs: [], anchor: 0, seenRev: 0, queue: [], lost: [] }));
  let uuids: Array<{ id: string; len: number }> = [];
  let n = 0;
  // The row as the person could see it. A silent press records its seq, so the seqs are compared apart.
  const snapshot = async (withSeqs = false) => { const r: any = await rowOf(w.t, conv); const { seqs, delete_requested, ...rest } = r ?? {}; return JSON.stringify([withSeqs ? r : rest, (await convOf(w.t, conv))?.temporary_expired_at !== undefined, (await convOf(w.t, conv))?.message_count]); };
  const all = async () => w.t.run(async (ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
  /** What a list of rows says, by row: what a window showed is compared with what the server has by this, never by a count or a length. */
  const saidBy = (rows: readonly any[]) => Object.fromEntries(rows.map((m) => [String(m._id), contentOf(m)]));

  const cid = String(conv);
  /** Runs one read of a window with that window's messages in the real store, and takes them back out. */
  async function inWindow<T>(d: Win, fn: () => Promise<T>): Promise<T> {
    useInboxStore.setState({ messages: { [cid]: d.msgs }, pagination: d.pag ? { [cid]: d.pag } : {} } as any);
    try { return await fn(); } finally { const st = useInboxStore.getState(); d.msgs = st.messages[cid] ?? []; d.pag = st.pagination[cid]; }
  }
  const query = (fn: any, args: any) => w.as(w.me).query(fn, { conversation_id: cid, ...args });
  /** The newest page, which replaces the window's messages and stamps what they are in step with (the hook's fetchSnapshot). */
  const snapshotOf = (d: Win) => inWindow(d, async () => {
    const res: any = await query(api.conversations.listMessages, { paginationOpts: { numItems: 50, cursor: null } });
    const page = [...(res?.page ?? [])].reverse();
    useInboxStore.getState().setMessages(cid, page, { hasMoreAbove: !res?.isDone, initialized: true });
    d.anchor = page.length ? page[page.length - 1].timestamp - 1 : 0;
    d.snapshotAt = (await convOf(w.t, conv))?.message_count;
    stats.snapshots++;
  });
  /** The live tail past the anchor the window opened with. */
  const tailOf = (d: Win) => inWindow(d, async () => {
    const res: any = await query(api.conversations.listMessagesTail, { after_timestamp: d.anchor });
    if (res) useInboxStore.getState().applyTailMessages(cid, d.anchor, res.messages ?? [], res.last_timestamp ?? null);
  });
  /** One pass of the recovery poll: a revision that moved reads the newest page, and a count the window could not explain, once the
   *  read forward from its newest row found nothing newer, reads a few of the newest rows once per count and ADDS them. */
  async function recover(d: Win) {
    const c = await convOf(w.t, conv);
    if (!c || !d.msgs.length) return;
    const revision = c.transcript_revision ?? 0;
    if (revision > d.seenRev) { d.seenRev = revision; await snapshotOf(d); return; }
    const count = c.message_count ?? 0;
    if (d.msgs.length >= count) return;
    await inWindow(d, async () => {
      const res: any = await query(api.conversations.getNewMessages, { after_timestamp: d.msgs[d.msgs.length - 1].timestamp - 1 });
      if (res?.messages?.length) useInboxStore.getState().mergeMessages(cid, res.messages, "append", { initialized: true });
    });
    if (d.msgs.length < count && d.snapshotAt !== count) {
      d.snapshotAt = count;
      await inWindow(d, async () => {
        const res: any = await query(api.conversations.listMessages, { paginationOpts: { numItems: 50, cursor: null } });
        if (res?.page?.length) useInboxStore.getState().mergeMessages(cid, [...res.page].reverse(), "append");
      });
    }
  }
  /** What a window shows after it reads the feed and its messages (the sync of a real window). */
  async function sync(d: Win) {
    const feed = (await w.as(w.me).query(api.sessionDelete.listTemporary, {})).find((r: any) => r.conversation_id === conv) as any;
    d.view = { row: feed ? { phase: feed.phase, rev: feed.rev } : undefined };
    if (!d.loaded) { d.msgs = []; d.pag = undefined; return; }
    if (!d.msgs.length) await snapshotOf(d); else await tailOf(d);
    if (rand() < 0.6) await recover(d);
  }
  const build = (d: Win, action: string): P => {
    const base = { window: d.windowId, seq: ++d.seq, rev: heldRev(d.view.row, d.learned) };
    // A Keep takes the row out of the window's store (the real client deletes it), so its next press names only what the window learned.
    if (action === "keepTemporary") d.view = { ...d.view, row: undefined };
    return base;
  };
  /** Delete now's review (store/temporaryReview): one fresh read; the press names its three values when every row from the
   *  oldest on screen up is there with that content, and otherwise the rows are put on screen and no press is made. */
  async function buildDelete(d: Win): Promise<Entry | null> {
    const first = d.msgs[0];
    const read: any = await query(api.sessionDelete.readForPress, first ? { from: { id: String(first._id), timestamp: first.timestamp } } : {});
    const verdict = read ? judgeRead(d.msgs, read) : "same";
    if (!read || verdict !== "same") {
      if (read) await inWindow(d, async () => putNewestPage(cid, read, verdict === "add"));
      stats.reviewLoaded++;
      return null;
    }
    if (read.tail_signature === null) return null;
    const base = { window: d.windowId, seq: ++d.seq, rev: heldRev(d.view.row, d.learned) };
    return { id: `${d.name}${++n}`, action: "deleteTemporaryNow", press: { ...base, messages: read.message_count, transcript: read.transcript_revision, tail: read.tail_signature, at: Date.now() }, held: saidBy(read.page) };
  }
  // What the test knows of the server without asking it: told answers, per press.
  const toldWhen = new Map<string, string>();
  const first = new Map<string, "told" | "silent" | "applied">();
  // The highest seq of each window the server remembered: an applied press, or a Make temporary on a row that is already temporary and
  // active, or a Delete now on a row already expired (which is what the person asked for). A press of that window with a lower seq is passed over, and only for this: a Make temporary on an expired row changed
  // nothing and is not remembered, or a Keep of the same window that comes after it would be dropped and the session deleted a day on.
  const remembered = new Map<string, number>();
  let lastRev = 0;
  // The last press the server applied, as the person's windows can tell it: who sent it, whether it saw the row it changed, and the
  // revision it left. A press follows it only when it came from the same window, later, with the row where that press left it.
  let prev: { window: string; seq: number; saw: boolean; revAfter: number } | undefined;

  async function deliver(d: Win, e: Entry, canLose: boolean) {
    const before = await snapshot();
    const beforeSeqs = await snapshot(true);
    const rowBefore = await rowOf(w.t, conv);
    const convBefore = await convOf(w.t, conv);
    const saidBefore = saidBy(await all());
    const answer = await send(e.action, e.press); // any throw fails the run
    const rowAfter = await rowOf(w.t, conv);
    const kind: "told" | "silent" | "applied" =
      e.action === "markTemporary" ? (answer.ignored ? (answer.reason === "kept" ? "told" : "silent") : (rowAfter?.rev !== rowBefore?.rev ? "applied" : "silent"))
      : e.action === "keepTemporary" ? (answer.ignored ? "silent" : "applied")
      : answer.status === "revived" || answer.status === "changed" ? (answer.replay ? "silent" : "told") : answer.status === "expired" && !answer.replay && rowBefore?.phase === "active" ? "applied" : "silent";
    // A press that changed nothing says so, and one that changed the row raised its revision by exactly one.
    stats[kind]++;
    if (e.action === "deleteTemporaryNow" && kind === "applied") stats.deleteApplied++;
    if (e.action === "deleteTemporaryNow" && kind === "told") stats.deleteTold++;
    // A window that never saw what the session holds is refused: the press that deletes only ever names rows the window read.
    if (e.action === "deleteTemporaryNow" && kind === "told" && JSON.stringify(e.held) !== JSON.stringify(saidBefore)) stats.unseenRefused++;
    if (e.action === "keepTemporary" && !rowBefore && kind === "applied") stats.keepNoRow++;
    if (kind !== "applied") expect(await snapshot()).toBe(before);
    // The mark that the person asked for the delete is set by a Delete now the server took, on a row that had expired already too, and by nothing else.
    if (rowAfter?.delete_requested && !rowBefore?.delete_requested) expect([e.action, answer.status, answer.replay]).toEqual(["deleteTemporaryNow", "expired", undefined]);
    // ...and an ignored one that was told is not remembered, so its resend gets the same answer.
    if (kind === "told") expect(await snapshot(true)).toBe(beforeSeqs);
    if (kind === "applied") { expect((rowAfter?.rev ?? 1)).toBe((rowBefore?.rev ?? 0) + 1); }
    expect((rowAfter?.rev ?? 1)).toBeGreaterThanOrEqual(lastRev);
    lastRev = rowAfter?.rev ?? lastRev;
    // A press ignored once is told again at its resend, unless its own window has passed it since.
    const prior = first.get(e.id);
    if (kind === "applied" || (e.action === "markTemporary" && rowBefore?.phase === "active" && !answer.ignored) || (e.action === "deleteTemporaryNow" && answer.status === "expired" && !answer.replay)) remembered.set(e.press.window, Math.max(remembered.get(e.press.window) ?? 0, e.press.seq));
    // A Keep is ignored only as a resend of one that applied, or because a later press of its own window was remembered.
    if (e.action === "keepTemporary" && kind === "silent" && prior !== "applied") expect(remembered.get(e.press.window) ?? 0).toBeGreaterThan(e.press.seq);
    if (prior === "applied") expect(kind).toBe("silent"); // once applied, every resend is a replay
    // A told press whose row has not moved since is told again at its resend (it is never remembered), unless its window passed it.
    const toldAt = toldWhen.get(e.id);
    const passed = (rowAfter?.seqs?.find((x: any) => x.w === e.press.window)?.s ?? 0) > e.press.seq;
    if (toldAt !== undefined && toldAt === `${rowBefore?.rev}.${rowBefore?.phase}.${convBefore?.temporary_expired_at}` && !passed) expect(kind).toBe("told");
    if (kind === "told") toldWhen.set(e.id, `${rowBefore?.rev}.${rowBefore?.phase}.${convBefore?.temporary_expired_at}`);
    if (prior === undefined || prior === "silent" || kind === "applied") first.set(e.id, kind);
    // Nothing unseen is hidden: a Delete now that hid the session named the messages as they were.
    if (e.action === "deleteTemporaryNow" && kind === "applied") {
      expect(e.press.messages).toBe(convBefore?.message_count ?? 0);
      expect(e.press.transcript).toBe(convBefore?.transcript_revision ?? 0);
      // Every row the server held then was on screen with that content when the person looked: the rows, not their count or a tail.
      expect(saidBefore).toEqual(e.held!);
    }
    // A press that changed a row it did not just create saw it: it named its revision, or came right after its own window's applied
    // press that had itself seen the row, with nothing in between. A Keep always applies, seen or not, but only a Keep that saw counts.
    const saw = rowBefore === null || e.press.rev === rowBefore.rev || (!!prev && prev.saw && prev.window === e.press.window && prev.seq < e.press.seq && prev.revAfter === rowBefore.rev);
    if (kind === "applied" && rowBefore && e.action !== "keepTemporary") expect(saw).toBe(true);
    if (kind === "applied") prev = { window: e.press.window, seq: e.press.seq, saw, revAfter: rowAfter?.rev ?? 1 };
    if (e.action === "keepTemporary") expect(answer.ignored === true && kind !== "silent").toBe(false);
    if (canLose && rand() < 0.3) { d.lost.push(e); return; }
    if (typeof answer.rev === "number") d.learned = Math.max(d.learned ?? 0, answer.rev);
  }
  async function drain(d: Win) {
    d.online = true;
    while (d.queue.length) await deliver(d, d.queue.splice(Math.floor(rand() * d.queue.length), 1)[0], true);
    for (const e of d.lost.splice(0)) await deliver(d, e, false);
    await sync(d);
  }

  /** A write of the third place (the person's agent, a resync, the turn engine): a message added, grown, swapped or removed, or a revival. */
  async function writeOne(between = false) {
    // A write that lands between a press being made and arriving is mostly one that leaves the count where it was: errors retracted by as many real messages, a message swapped.
    const what = between ? pick(["turn", "turn", "turn", "swap", "banner", "add"] as const) : pick(["add", "grow", "swap", "dropOld", "banner", "banner", "turn", "turn", "revive"] as const);
    const rev0 = (await convOf(w.t, conv))?.transcript_revision ?? 0;
    if (what === "banner") { stats.banners++; await say(`b${++n}`, "API Error: 529 Overloaded"); } // retracted by the next real turn
    else if (what === "turn") {
      // As many real messages as there are errors to retract, so the count ends where it was while rows came and went behind the tail
      // (one batch, or one write each: the two paths that retract errors, by seed).
      const recent = (await all()).slice(-12);
      const k = Math.max(1, recent.filter((m: any) => m.content === "API Error: 529 Overloaded").length);
      const ids = Array.from({ length: k }, () => `m${++n}`);
      if (Math.floor(seed / 2) % 2 === 0) await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: ids.map((id) => ({ message_uuid: id, role: "assistant", content: "turn", timestamp: ts() })) } as any);
      else for (const id of ids) await w.as(w.me).mutation(api.messages.addMessage, { conversation_id: conv, message_uuid: id, role: "assistant", content: "turn", timestamp: ts() } as any);
      for (const id of ids) uuids.push({ id, len: 1 });
    }
    else if (what === "add" || uuids.length === 0) { const id = `m${++n}`; await say(id, "x".repeat(1 + Math.floor(rand() * 5))); uuids.push({ id, len: 1 }); }
    else if (what === "grow") { stats.grew++; const m = uuids[uuids.length - 1]; m.len += 2; await say(m.id, "x".repeat(m.len)); }
    else if (what === "dropOld") { if (uuids.length > 1) { stats.countFell++; const m = uuids.shift()!; await drop(m.id); } } // the count falls, the newest message stays
    else if (what === "swap") { const m = uuids.pop()!; await drop(m.id); const id = `m${++n}`; await say(id, "y"); uuids.push({ id, len: 1 }); }
    else if ((await rowOf(w.t, conv))?.phase === "active") { // an expiry, then a message after it
      await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { phase: "expired", expired_at: Date.now() - 1000, delete_at: Date.now() + 23 * HOUR }); await ctx.db.patch(conv, { temporary_expired_at: Date.now() - 1000 }); });
      const id = `m${++n}`; await say(id, "back"); uuids.push({ id, len: 1 });
    }
    // A real turn that took a banner away raised the revision, whatever happened to the count.
    if (what === "turn" && ((await convOf(w.t, conv))?.transcript_revision ?? 0) > rev0) stats.bannersGone++;
  }

  // One message dated ahead (a machine with a fast clock) on most runs: everything after it sits outside the tail Delete now signs.
  if (seed % 3 !== 0) { stats.fastRows++; await say("fast", "dated ahead", Date.now() + (seed % 2 ? 10 * 60_000 : 3 * HOUR)); uuids.push({ id: "fast", len: 1 }); for (const b of ["b0", "b0b"]) await say(b, "API Error: 529 Overloaded"); }
  for (const d of wins) await sync(d);
  for (let step = 0; step < 36; step++) {
    const d = pick(wins);
    const roll = rand();
    if (roll < 0.10) { d.online = false; continue; }
    if (roll < 0.22) { await drain(d); continue; }
    if (roll < 0.28) { d.windowId = `w-${seed}-${d.name}-${step}`; d.seq = 0; d.learned = undefined; await sync(d); continue; } // a reload: the outbox keeps its presses
    if (roll < 0.33) { d.loaded = !d.loaded; await sync(d); continue; }
    if (roll < 0.37 && d.lost.length) { await deliver(d, pick(d.lost), false); continue; }                       // a resend in between
    if (roll < 0.52) { await writeOne(); continue; } // a third place writes
    // Delete now is offered by a window that shows a temporary row (a session with none has nothing to delete).
    const action = pick(d.view.row ? ["markTemporary", "markTemporary", "keepTemporary", "deleteTemporaryNow"] as const : ["markTemporary", "markTemporary", "keepTemporary"] as const);
    if (d.online && rand() < 0.5) await sync(d); // a window that is online has usually heard the server's last push
    // Delete now reads the end of the session first, which needs a connection: an offline window makes no press.
    if (action === "deleteTemporaryNow" && !d.online) continue;
    const e: Entry | null = action === "deleteTemporaryNow" ? await buildDelete(d) : { id: `${d.name}${++n}`, action, press: build(d, action) };
    if (!e) continue;
    if (d.online && rand() < 0.4) await writeOne(true); // a write lands between the press being made and arriving
    if (d.online) await deliver(d, e, true); else d.queue.push(e);
  }
  // The last press of the person is a Keep, from a window that may or may not have heard the server's last push, and every press
  // pressed before it still travels (offline queues, lost answers). Whatever order they arrive in, the session ends kept.
  const last = pick(wins);
  if (last.online && rand() < 0.5) await sync(last);
  const lastKeep: Entry = { id: `${last.name}${++n}`, action: "keepTemporary", press: build(last, "keepTemporary") };
  // The other window pressed Make temporary after that Keep, from a view that did not hear of it (offline or not synced since):
  // a Make temporary that did not see the Keep never undoes it, whichever of the two arrives first, and the Keep that comes late
  // after a Make temporary on a row that has expired still applies.
  // Half the runs press that Make temporary from the Keep's own window instead (the person's Keep, then their Make temporary, and the
  // Keep arrives late), on a session that has expired meanwhile in some: there the end is whatever the order allows, and the check
  // above holds that a Keep is never passed over for a press that changed nothing.
  const sameWindow = rand() < 0.5;
  if (rand() < 0.4 && (await rowOf(w.t, conv))?.phase === "active") {
    await w.t.run(async (ctx: any) => { const r = await ctx.db.query("temporary_sessions").first(); await ctx.db.patch(r._id, { phase: "expired", expired_at: Date.now() - 1000, delete_at: Date.now() + 23 * HOUR }); await ctx.db.patch(conv, { temporary_expired_at: Date.now() - 1000 }); });
    stats.expiredEnd++;
  }
  const other = sameWindow ? last : wins.find((x) => x !== last)!;
  const lateMark: Entry = { id: `${other.name}${++n}`, action: "markTemporary", press: build(other, "markTemporary") };
  stats.markAfterKeep++;
  if (sameWindow) stats.sameWindowEnd++;
  other.queue.push(lateMark);
  if (last.online && rand() < 0.5) await deliver(last, lastKeep, true); else last.queue.push(lastKeep);
  for (let pass = 0; pass < 2; pass++) for (const d of rand() < 0.5 ? wins : [...wins].reverse()) await drain(d);
  if (!sameWindow) expect(await rowOf(w.t, conv)).toMatchObject({ phase: "permanent", permanent_reason: "kept" });
  stats.endedKept++;
  // Settled: the row is in one state, a hidden session is an expired one, and nothing is still waiting.
  const row = await rowOf(w.t, conv);
  const hiddenNow = (await convOf(w.t, conv))?.temporary_expired_at !== undefined;
  if (row) { expect(["active", "expired", "permanent"]).toContain(row.phase); expect(hiddenNow).toBe(row.phase === "expired"); }
  else expect(hiddenNow).toBe(false);
  for (const d of wins) { expect(d.queue).toEqual([]); expect(d.lost).toEqual([]); }
}

afterAll(() => {
  // The runs reached every branch the oracle judges (a vacuous pass would hold with none of them).
  expect(stats.endedKept).toBe(SEEDS);
  expect(stats.applied).toBeGreaterThan(100);
  expect(stats.told).toBeGreaterThan(30);
  expect(stats.deleteApplied).toBeGreaterThan(10);
  expect(stats.deleteTold).toBeGreaterThan(10);
  expect(stats.unseenRefused).toBeGreaterThan(10);
  expect(stats.reviewLoaded).toBeGreaterThan(10);
  expect(stats.snapshots).toBeGreaterThan(100);
  expect(stats.keepNoRow).toBeGreaterThan(5);
  expect(stats.countFell).toBeGreaterThan(10);
  expect(stats.grew).toBeGreaterThan(10);
  expect(stats.fastRows).toBe(SEEDS - SEEDS / 3);
  expect(stats.banners).toBeGreaterThan(20);
  expect(stats.bannersGone).toBeGreaterThan(10);
  expect(stats.markAfterKeep).toBe(SEEDS);
  expect(stats.sameWindowEnd).toBeGreaterThan(15);
  expect(stats.expiredEnd).toBeGreaterThan(8);
});

describe("two devices and a third place, random presses", () => {
  for (let seed = 1; seed <= SEEDS; seed++) test(`seed ${seed}${seed % 2 ? " (starts unmarked)" : ""}`, () => run(seed, seed % 2 === 1));
});
