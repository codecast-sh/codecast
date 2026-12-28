import { describe, expect, test } from "bun:test";
import { sessionCardLine, type CardLineRow } from "../sessionCardLine";
import { movedQueueOrder, queueOrder, renumberQueue } from "../workQueue";

// The work queue on the inbox card (components/inbox/ModernSessionCard) and
// the order a drag or Start now writes on the draft (store moveQueuedStart,
// startQueuedNow).

const NOW = 1_700_000_000_000;
const row = (extra: Partial<CardLineRow> = {}): CardLineRow => ({ message_count: 0, updated_at: NOW - 60_000, ...extra } as CardLineRow);

describe("a queued session's card line", () => {
  test("says its place, as words read it, and marks the reason as the queue's", () => {
    const words = (n: number) => sessionCardLine({ row: row(), status: "starting", now: NOW, queuedPlace: n });
    expect(words(1)).toMatchObject({ reason: "Waiting to start · 1st", queuedPlace: 1 });
    expect(words(2).reason).toBe("Waiting to start · 2nd");
    expect(words(3).reason).toBe("Waiting to start · 3rd");
    expect(words(4).reason).toBe("Waiting to start · 4th");
    expect(words(11).reason).toBe("Waiting to start · 11th");
    expect(words(12).reason).toBe("Waiting to start · 12th");
    expect(words(13).reason).toBe("Waiting to start · 13th");
    expect(words(21).reason).toBe("Waiting to start · 21st");
    expect(words(22).reason).toBe("Waiting to start · 22nd");
    expect(words(23).reason).toBe("Waiting to start · 23rd");
    expect(words(111).reason).toBe("Waiting to start · 111th");
    expect(words(112).reason).toBe("Waiting to start · 112th");
  });

  test("is the queue's in any live state, and says nothing of it otherwise", () => {
    for (const status of ["starting", "idle", "working", "needs_you"] as const) {
      expect(sessionCardLine({ row: row(), status, now: NOW, queuedPlace: 5 })).toMatchObject({ reason: "Waiting to start · 5th", queuedPlace: 5 });
    }
    const plain = sessionCardLine({ row: row(), status: "idle", now: NOW });
    expect(plain.queuedPlace).toBeNull();
    expect(plain.reason).not.toMatch(/Queued/);
    expect(sessionCardLine({ row: row(), status: "idle", now: NOW, queuedPlace: null }).queuedPlace).toBeNull();
  });

  test("gives way to a stash or kill, to the person's own move in flight, and to a subagent slot", () => {
    expect(sessionCardLine({ row: row(), status: "killed", now: NOW, queuedPlace: 2 }).queuedPlace).toBeNull();
    expect(sessionCardLine({ row: row(), status: "stashed", now: NOW, queuedPlace: 2 }).queuedPlace).toBeNull();
    expect(sessionCardLine({ row: row(), status: "starting", now: NOW, queuedPlace: 2, live: { restarting: true } })).toMatchObject({ reason: "Restarting", queuedPlace: null });
    expect(sessionCardLine({ row: row({ subagent_slot: "queued" }), status: "starting", now: NOW, queuedPlace: 2 })).toMatchObject({ reason: "Waiting to start", queuedPlace: null });
  });

  test("outranks Sending: its first message is held until a machine has room", () => {
    expect(sessionCardLine({ row: row(), status: "working", now: NOW, queuedPlace: 3, live: { pendingSend: true } })).toMatchObject({ reason: "Waiting to start · 3rd", queuedPlace: 3 });
    expect(sessionCardLine({ row: row(), status: "working", now: NOW, live: { pendingSend: true } }).reason).toBe("Sending");
  });
});

describe("the queue's order on the draft", () => {
  const places = () => ({ a: 1, b: 2, c: 3, d: 4 });

  test("a row moves to just before another, or to the end", () => {
    expect(movedQueueOrder(places(), "d", "b")).toEqual(["a", "d", "b", "c"]);
    expect(movedQueueOrder(places(), "a", "d")).toEqual(["b", "c", "a", "d"]);
    expect(movedQueueOrder(places(), "a", null)).toEqual(["b", "c", "d", "a"]);
    expect(movedQueueOrder(places(), "b", "gone")).toEqual(["a", "c", "d", "b"]);
  });

  test("renumbering writes only the places that changed", () => {
    const p: Record<string, number> = places();
    const writes: string[] = [];
    const tracked = new Proxy(p, { set(t, k, v) { writes.push(String(k)); t[k as string] = v; return true; } });
    renumberQueue(tracked, movedQueueOrder(p, "d", "c"));
    expect(p).toEqual({ a: 1, b: 2, d: 3, c: 4 });
    expect(writes.sort()).toEqual(["c", "d"]);
    expect(queueOrder(p)).toEqual(["a", "b", "d", "c"]);
  });
});
