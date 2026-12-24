// What the "Since you looked" tile draws (recapTileView), one decision for web and phone.
// Each test is one row of the table in recapTileView.ts's header.
// Run: bun test lib/recapTileView.test.ts
import { describe, expect, test } from "bun:test";
import { messageTime, noteKind, recapDrawnNow, recapTileView, type RecapDrawn } from "./recapTileView";

const did = { group: "did" as const, text: "ran the tests", message_id: "m1", at: 1 };
const changed = { group: "changed" as const, text: "edited a.ts", message_id: "m2", at: 2 };
const newer = { group: "did" as const, text: "pushed the branch", message_id: "m3", at: 3 };
const note = (status: "pending" | "ready" | "failed", bullets: Array<typeof did> = []) => ({ status, bullets });
const NOTES = { writing: null, pending: note("pending"), ready: note("ready", [did, changed]), empty: note("ready"), failed: note("failed"), rewritten: note("ready", [did, newer]) };
type Key = keyof typeof NOTES;
type Opts = { waiting?: number; open?: boolean; drawn?: RecapDrawn; mountedAs?: Key; mountedWaiting?: number };
/** One state of the table: the note now, what the row had when it mounted (the note and the count it had then), whether it is open. */
const view = (n: Key, o: Opts = {}) => {
  const waiting = o.waiting ?? 0;
  const drawn = o.drawn ?? recapDrawnNow(NOTES[o.mountedAs ?? n], o.mountedWaiting ?? waiting);
  return recapTileView({ recap: NOTES[n], waiting, open: o.open ?? true, drawn });
};

describe("the kinds of note", () => {
  test("no note, a pending one and a loading one are being written", () => {
    for (const recap of [null, undefined, note("pending")]) expect(noteKind(recap)).toBe("writing");
  });
  test("bullets make a note ready whatever its status: a rewrite in progress or a failed one keeps the old bullets", () => {
    for (const status of ["ready", "pending", "failed"] as const) expect(noteKind(note(status, [did]))).toBe("ready");
  });
  test("a ready note with no bullets is empty, a failed one with none is failed", () => {
    expect(noteKind(note("ready"))).toBe("empty");
    expect(noteKind(note("failed"))).toBe("failed");
  });
});

describe("no note yet", () => {
  test("open: one line with the pulse, no button, no chevron, no body", () => {
    for (const n of ["writing", "pending"] as const) {
      const v = view(n);
      expect(v).toMatchObject({ visible: true, press: null, expanded: false, status: "writing", body: false, waitingGroup: false });
    }
  });
  test("folded and never asked: no word, no pulse, and the header is a button that unfolds it", () => {
    expect(view("writing", { open: false })).toMatchObject({ visible: true, press: "unfold", expanded: false, status: null, body: false });
  });
  test("folded with the row really pending: the writing word stays, and the header still unfolds", () => {
    expect(view("pending", { open: false })).toMatchObject({ visible: true, press: "unfold", status: "writing" });
  });
  test("open with something waiting, mounted that way: the waiting group shows and the header folds it", () => {
    expect(view("writing", { waiting: 2 })).toMatchObject({ visible: true, press: "fold", expanded: true, status: "writing", body: true, waitingGroup: true });
  });
  test("folded with something waiting: the header opens it", () => {
    expect(view("writing", { waiting: 2, open: false })).toMatchObject({ press: "unfold", expanded: false, status: null, body: false });
  });
});

describe("a row that mounts with a note draws it", () => {
  test("open: the bullets, and the header folds", () => {
    const v = view("ready");
    expect(v).toMatchObject({ visible: true, press: "fold", expanded: true, status: null, body: true, waitingGroup: false, held: false });
    expect(v.did).toEqual([did]);
    expect(v.changed).toEqual([changed]);
  });
  test("open with something waiting: waiting first, then the bullets", () => {
    expect(view("ready", { waiting: 1 })).toMatchObject({ press: "fold", body: true, waitingGroup: true, did: [did], changed: [changed] });
  });
  test("folded: one line, and the header opens it", () => {
    const v = view("ready", { open: false });
    expect(v).toMatchObject({ visible: true, press: "unfold", expanded: false, body: false });
    expect(v.did).toEqual([]);
  });
});

describe("a note that lands while the line is on the page waits for a press", () => {
  const late = (o: Opts = {}) => view("ready", { mountedAs: "writing", ...o });
  test("the line says it is ready, and the header is the button that takes it, with no body", () => {
    const v = late();
    expect(v).toMatchObject({ visible: true, press: "reveal", expanded: false, status: "ready", body: false, held: true });
    expect(v.did).toEqual([]);
  });
  test("a folded tile is held too, and the press takes the note and opens it", () => {
    expect(late({ open: false })).toMatchObject({ press: "reveal", status: "ready", body: false });
  });
  test("a note that was empty or failed at mount, with nothing drawn, is held the same way when it lands", () => {
    for (const first of ["empty", "failed"] as const) expect(view("ready", { mountedAs: first })).toMatchObject({ visible: true, press: "reveal", status: "ready", body: false });
  });
  test("after the press (the row's drawn is what `take` gave) the bullets are drawn and the header folds", () => {
    const held = late();
    const v = recapTileView({ recap: NOTES.ready, waiting: 0, open: true, drawn: held.take });
    expect(v).toMatchObject({ press: "fold", expanded: true, status: null, body: true, held: false, did: [did], changed: [changed] });
  });
});

describe("a note written again while an older one is drawn", () => {
  test("the old bullets stay, the line says ready and a press takes the new ones", () => {
    const v = view("rewritten", { mountedAs: "ready" });
    expect(v).toMatchObject({ press: "reveal", status: "ready", held: true, body: true, did: [did], changed: [changed] });
    expect(v.did).not.toContainEqual(newer);
  });
  test("a press takes the new bullets and keeps the tile open", () => {
    const v = view("rewritten", { mountedAs: "ready" });
    expect(v.take.bullets).toEqual(NOTES.rewritten.bullets);
    const after = recapTileView({ recap: NOTES.rewritten, waiting: 0, open: true, drawn: v.take });
    expect(after).toMatchObject({ press: "fold", status: null, did: [did, newer], changed: [] });
  });
  test("the same bullets written again are no news", () => {
    expect(view("ready", { mountedAs: "ready", drawn: recapDrawnNow({ status: "ready", bullets: [{ ...did }, { ...changed }] }, 0) })).toMatchObject({ press: "fold", status: null, held: false });
  });
  test("a rewrite in progress or failed keeps the same bullets and says nothing new", () => {
    const keeping = { status: "pending" as const, bullets: [did, changed] };
    expect(recapTileView({ recap: keeping, waiting: 0, open: true, drawn: recapDrawnNow(NOTES.ready, 0) })).toMatchObject({ press: "fold", status: null, held: false });
  });
  test("a failed note with no bullets does not take the drawn ones away or say failed over them", () => {
    expect(recapTileView({ recap: NOTES.failed, waiting: 0, open: true, drawn: recapDrawnNow(NOTES.ready, 0) })).toMatchObject({ press: "fold", status: null, did: [did], changed: [changed] });
  });
});

describe("what waits on the person", () => {
  test("the first items, while no waiting group is drawn: the count is in the line and a press draws them", () => {
    const v = view("ready", { waiting: 2, mountedWaiting: 0 });
    expect(v).toMatchObject({ press: "reveal", held: true, waitingGroup: false, status: null, body: true, did: [did] });
    expect(v.take.waiting).toBe(true);
    expect(recapTileView({ recap: NOTES.ready, waiting: 2, open: true, drawn: v.take })).toMatchObject({ press: "fold", waitingGroup: true });
  });
  test("with no body drawn at all, a press on the line opens it", () => {
    expect(view("writing", { waiting: 1, mountedWaiting: 0 })).toMatchObject({ press: "reveal", body: false, waitingGroup: false, status: "writing" });
    expect(view("ready", { waiting: 1, mountedWaiting: 0, mountedAs: "failed", open: false })).toMatchObject({ press: "reveal" });
  });
  test("a waiting group that is drawn follows the live items: another one joins it, one answered leaves it", () => {
    const drawn = recapDrawnNow(NOTES.ready, 2);
    for (const waiting of [1, 2, 3]) expect(recapTileView({ recap: NOTES.ready, waiting, open: true, drawn })).toMatchObject({ press: "fold", waitingGroup: true, held: false });
  });
  test("when the last one is answered the group is gone, and the next ones are news again", () => {
    const drawn = recapDrawnNow(NOTES.ready, 1);
    const none = recapTileView({ recap: NOTES.ready, waiting: 0, open: true, drawn });
    expect(none).toMatchObject({ waitingGroup: false, press: "fold", body: true });
    expect(none.next).toEqual({ ...drawn, waiting: false });
    expect(none.next).not.toBe(drawn);
    expect(recapTileView({ recap: NOTES.ready, waiting: 1, open: true, drawn: none.next })).toMatchObject({ press: "reveal", held: true, waitingGroup: false });
    // And `next` is the same object when nothing moved, so the caller stores nothing.
    expect(recapTileView({ recap: NOTES.ready, waiting: 1, open: true, drawn }).next).toBe(drawn);
  });
  test("a press while something newer is held takes it and never folds", () => {
    for (const open of [true, false]) expect(view("rewritten", { mountedAs: "ready", waiting: 1, open }).press).toBe("reveal");
  });
});

describe("a note with nothing to show", () => {
  test("a row that mounts with an empty or failed note and nothing waiting draws nothing", () => {
    for (const n of ["empty", "failed"] as const) for (const open of [true, false]) expect(view(n, { open }).visible).toBe(false);
  });
  test("a row that drew nothing at mount draws no line when the note is only being written", () => {
    expect(view("pending", { mountedAs: "failed" }).visible).toBe(false);
  });
  test("one that was being written when it mounted keeps its line, with a quiet word, no button and no chevron", () => {
    for (const n of ["empty", "failed"] as const) {
      const v = view(n, { mountedAs: "writing" });
      expect(v).toMatchObject({ visible: true, press: null, expanded: false, status: n, body: false, waitingGroup: false });
    }
  });
  test("a line that was drawn for what waited on the person stays when that is answered", () => {
    expect(view("failed", { mountedAs: "failed", mountedWaiting: 1 })).toMatchObject({ visible: true, press: null, status: "failed", body: false });
  });
  test("what waits on the person shows whatever happened to the note, and the header folds it", () => {
    for (const n of ["empty", "failed"] as const) {
      expect(view(n, { waiting: 2 })).toMatchObject({ visible: true, press: "fold", expanded: true, status: n, body: true, waitingGroup: true });
      expect(view(n, { waiting: 2, open: false })).toMatchObject({ visible: true, press: "unfold", expanded: false, status: n, body: false });
    }
  });
});

describe("a header is a button only when a press shows or takes something", () => {
  test("every button has a body to fold or open, something held to take, or a note to ask for", () => {
    const notes = Object.keys(NOTES) as Key[];
    for (const n of notes) for (const mountedAs of notes) for (const waiting of [0, 1]) for (const mountedWaiting of [0, 1]) for (const open of [true, false]) {
      const v = view(n, { waiting, open, mountedAs, mountedWaiting });
      if (!v.visible) continue;
      // The chevron never points down over nothing, and a held press is the only one that takes.
      if (v.expanded) expect(v.body).toBe(true);
      if (v.press === "reveal") expect(v.held).toBe(true);
      if (v.held) expect(v.press).toBe("reveal");
      if (v.press === "fold") expect(v.body).toBe(true);
      // A pulse (status writing) is only for a tile that is open or a row really pending.
      if (v.status === "writing") expect(open || n === "pending").toBe(true);
    }
  });
});

describe("a press puts a line on the page for good", () => {
  test("a row that mounted with a failed note, took the first item and saw it answered, stays", () => {
    // Mounted failed with nothing waiting: no line. An item arrives and the press takes it.
    let drawn = recapDrawnNow(NOTES.failed, 0);
    expect(drawn.line).toBe(false);
    expect(recapTileView({ recap: NOTES.failed, waiting: 0, open: true, drawn }).visible).toBe(false);
    const arrived = recapTileView({ recap: NOTES.failed, waiting: 1, open: true, drawn });
    expect(arrived).toMatchObject({ visible: true, press: "reveal" });
    drawn = arrived.take;
    expect(drawn.line).toBe(true);
    // The note is asked again, and the item is answered: the row is still there, on the pending note.
    const answered = recapTileView({ recap: NOTES.pending, waiting: 0, open: true, drawn });
    expect(answered).toMatchObject({ visible: true, status: "writing", body: false });
    drawn = answered.next;
    // The note lands: it is held, and the row stayed for it.
    expect(recapTileView({ recap: NOTES.ready, waiting: 0, open: true, drawn })).toMatchObject({ visible: true, press: "reveal", status: "ready" });
  });
  test("the drawn bullets stay when the server's answer goes null, and a press afterwards does not take them away", () => {
    let drawn = recapDrawnNow(NOTES.ready, 0);
    const mounted = recapTileView({ recap: NOTES.ready, waiting: 0, open: true, drawn });
    for (const recap of [null, undefined, NOTES.pending, NOTES.failed]) {
      const v = recapTileView({ recap, waiting: 0, open: true, drawn });
      expect([v.visible, v.did, v.changed, v.press]).toEqual([true, mounted.did, mounted.changed, "fold"]);
    }
    // An item arrives while the answer is null: its press takes the item and keeps the bullets.
    const arrived = recapTileView({ recap: null, waiting: 1, open: true, drawn });
    expect(arrived).toMatchObject({ press: "reveal", held: true });
    drawn = arrived.take;
    expect(drawn.bullets).toEqual([did, changed]);
    expect(recapTileView({ recap: null, waiting: 1, open: true, drawn })).toMatchObject({ visible: true, press: "fold", waitingGroup: true, did: [did] });
  });
});

describe("lost access", () => {
  test("open or folded, the drawn bullets go at once, the line goes and nothing is a button", () => {
    for (const open of [true, false]) {
      const drawn = recapDrawnNow(NOTES.ready, 0);
      expect(recapTileView({ recap: NOTES.ready, waiting: 0, open, drawn }).visible).toBe(true);
      // The store dropped the note (recap undefined) and the server said denied: the row has nothing to draw.
      for (const recap of [undefined, null, NOTES.ready, NOTES.failed]) {
        const v = recapTileView({ recap, waiting: 0, open, drawn, lost: true });
        expect(v).toMatchObject({ visible: false, press: null, body: false, did: [], changed: [], status: null });
      }
    }
  });
  test("what waits on the person stays, with no pulse and no dead-end press, and the emptied drawn is what the caller stores", () => {
    for (const open of [true, false]) {
      let drawn = recapDrawnNow(NOTES.ready, 1);
      const v = recapTileView({ recap: undefined, waiting: 1, open, drawn, lost: true });
      expect(v).toMatchObject({ visible: true, did: [], changed: [], status: null });
      expect(v.next.bullets).toEqual([]);
      drawn = v.next;
      // The next render with the stored drawn changes nothing more: no loop.
      expect(recapTileView({ recap: undefined, waiting: 1, open, drawn, lost: true }).next).toBe(drawn);
      if (!open) expect(v.press).toBe("unfold");
    }
    const folded = recapTileView({ recap: undefined, waiting: 0, open: false, drawn: recapDrawnNow(null, 1), lost: true });
    expect(folded).toMatchObject({ press: null, status: null });
  });
  test("access back: the note that returns is held for a press, never drawn under the reader, and the old bullets do not come back", () => {
    const lostView = recapTileView({ recap: undefined, waiting: 0, open: true, drawn: recapDrawnNow(NOTES.ready, 0), lost: true });
    const back = recapTileView({ recap: NOTES.ready, waiting: 0, open: true, drawn: lostView.next });
    expect(back).toMatchObject({ visible: true, press: "reveal", status: "ready", did: [], changed: [] });
  });
});

describe("a random walk over the tile and the state its caller keeps", () => {
  // A seeded walk: the note, the waiting count, folding and the press, with the caller's own rules (store `next`, a reveal press takes and unfolds).
  const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const pool = [null, undefined, NOTES.pending, NOTES.ready, NOTES.empty, NOTES.failed, NOTES.rewritten, note("failed", [did]), note("pending", [did, newer])];
  type State = { recap: (typeof pool)[number]; waiting: number; open: boolean; drawn: RecapDrawn };
  const look = (st: State) => recapTileView({ recap: st.recap, waiting: st.waiting, open: st.open, drawn: st.drawn });
  /** The caller's render loop: the row stores `next` and reads again. */
  const settle = (st: State) => { const v = look(st); if (v.next !== st.drawn) st.drawn = v.next; return look(st); };

  test("no dead end, no chevron over nothing, no pulse nobody answers, a reveal never folds, nothing drawn goes without a press", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
      const recap = pick(pool);
      const waiting = pick([0, 0, 1, 2]);
      const st: State = { recap, waiting, open: r() < 0.7, drawn: recapDrawnNow(recap, waiting) };
      let prev = settle(st);
      let touched = false;
      for (let step = 0; step < 60; step++) {
        const where = `seed ${seed} step ${step}`;
        const event = pick(["note", "note", "waiting", "waiting", "press", "press"] as const);
        let pressed = false;
        const before = st.drawn;
        if (event === "note") st.recap = pick(pool);
        else if (event === "waiting") st.waiting = Math.max(0, st.waiting + pick([-1, 1, 1, -2]));
        else if (prev.press) {
          pressed = true;
          touched = true;
          if (prev.press === "reveal") { st.drawn = prev.take; st.open = true; }
          else st.open = prev.press === "unfold";
        }
        const v = settle(st);
        // No dead end: what is on the page is a button, or says what it is (writing, empty, failed).
        if (v.visible) expect(v.press !== null || v.status !== null).toBe(true);
        // The chevron: down only over a body, and a folded button that is not held opens onto something.
        if (v.press === "fold") expect([where, v.body]).toEqual([where, true]);
        if (v.expanded) expect(v.body).toBe(true);
        if (v.press === "unfold") { const open = recapTileView({ recap: st.recap, waiting: st.waiting, open: true, drawn: st.drawn }); expect([where, open.body || open.status !== null]).toEqual([where, true]); }
        // A pulse is only for an ask on its way or about to be: the row is pending, or the tile is open and the note is not written.
        if (v.status === "writing") expect([where, st.open || st.recap?.status === "pending"]).toEqual([where, true]);
        // A reveal press never folds, and takes what it announced.
        if (pressed && prev.press === "reveal") expect([where, st.open, v.held]).toEqual([where, true, false]);
        // A row the person pressed stays on the page for the rest of the walk.
        if (touched) expect([where, v.visible]).toEqual([where, true]);
        // Nothing drawn goes without a press, except a waiting group: a line that was on the page stays, and so do the bullets.
        if (!pressed && prev.visible) {
          if (before.line) expect([where, v.visible]).toEqual([where, true]);
          if (v.visible) expect([where, v.did, v.changed]).toEqual([where, prev.did, prev.changed]);
        }
        prev = v;
      }
    }
  });
});

describe("the message time", () => {
  const at = new Date(2026, 11, 18, 14, 5).getTime();
  test("the clock for today", () => {
    const label = messageTime(at, "en-US", new Date(2026, 11, 18, 23, 0).getTime());
    expect(label).toBe("2:05 PM");
  });
  test("the day and the clock before today, taken from the `now` it is given", () => {
    expect(messageTime(at, "en-US", new Date(2026, 11, 19, 9, 0).getTime())).toBe("Dec 18, 2:05 PM");
    // The same instant reads as today once `now` is that day.
    expect(messageTime(at, "en-US", at + 1000)).toBe("2:05 PM");
  });
});
