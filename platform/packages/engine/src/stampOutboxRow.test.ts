// F39 without the scan (soak 103814): a new outbox row's stamp comes from the
// stamp row beside the outbox, and the guarantees are mintOutboxStamp's and
// keptOutboxStamp's: no two rows share a stamp, a new row is stamped past
// every row on disk, and a row put again keeps its own stamp.
import { describe, expect, it } from "bun:test";
import { stampOutboxRow, type OutboxStampAccess } from "./stampClock";

function disk(rows: number[], high?: number) {
  const s = { rows: [...rows], high, scans: 0 };
  const access: OutboxStampAccess = {
    stamps: async () => { s.scans++; return [...s.rows]; },
    high: { read: async () => s.high, write: async (ts) => { s.high = ts; } },
  };
  const put = async (own: number, keep = false) => { const ts = await stampOutboxRow(access, own, keep); s.rows.push(ts); return ts; };
  return { s, access, put };
}

describe("stampOutboxRow", () => {
  it("a new row is stamped past every row on disk, read from the stamp row without a scan", async () => {
    const now = Date.now();
    const d = disk([now - 10, now - 5], now - 5);
    expect(await d.put(now - 20)).toBe(now - 4);
    expect(d.s.scans).toBe(0);
    expect(d.s.high).toBe(now - 4);
  });

  it("an unseeded stamp row is seeded by one scan, and later rows do not scan", async () => {
    const now = Date.now();
    const d = disk([now - 3, now - 9]);
    expect(await d.put(now - 20)).toBe(now - 2);
    expect(await d.put(now - 20)).toBe(now - 1);
    expect(d.s.scans).toBe(1);
  });

  it("many rows from two windows in turn never share a stamp and stay in write order", async () => {
    const now = Date.now();
    const d = disk([]);
    const out: number[] = [];
    for (let i = 0; i < 164; i++) out.push(await d.put(now - 1000));
    expect(new Set(out).size).toBe(out.length);
    expect([...out].sort((a, b) => a - b)).toEqual(out);
  });

  it("a row whose own stamp is later than the highest keeps it and raises the stamp row", async () => {
    const now = Date.now();
    const d = disk([now - 10], now - 10);
    expect(await d.put(now)).toBe(now);
    expect(d.s.high).toBe(now);
  });

  it("a row put again keeps its stamp, moving off an exact collision to below the next stamp", async () => {
    const now = Date.now();
    const d = disk([now - 10, now - 8], now - 8);
    expect(await d.put(now - 9, true)).toBe(now - 9);
    expect(await d.put(now - 10, true)).toBe(now - 9.5);
    expect(d.s.high).toBe(now - 8);
  });

  it("with no stamp store (a database not yet upgraded) every row scans, with the same stamps", async () => {
    const now = Date.now();
    const rows = [now - 10];
    const access: OutboxStampAccess = { stamps: async () => [...rows], high: null };
    expect(await stampOutboxRow(access, now - 20, false)).toBe(now - 9);
  });
});
