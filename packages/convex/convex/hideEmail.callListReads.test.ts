// The calls list names each call's participants for its reader. A participant whose stored name is an address (written
// before they hid it) asks who hides: that is read once per person and address for the whole list, not once per call.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { listCallsCore } from "./callReads";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);
const CALLS = 20;

/** A db that counts the documents each read returns. */
function counting(db: any) {
  const count = { docs: 0 };
  const wrapQuery = (q: any): any => new Proxy(q, {
    get(target, prop) {
      const v = target[prop];
      if (prop === Symbol.asyncIterator) return () => { const it = v.call(target); return { next: async () => { const r = await it.next(); if (!r.done) count.docs++; return r; } }; };
      if (typeof v !== "function") return v;
      return (...args: any[]) => {
        const r = v.apply(target, args);
        if (r && typeof r.then === "function") return r.then((rows: any) => { count.docs += Array.isArray(rows) ? rows.length : rows ? 1 : 0; return rows; });
        return r && typeof r === "object" ? wrapQuery(r) : r;
      };
    },
  });
  const wrapped = new Proxy(db, {
    get(target, prop) {
      const v = target[prop];
      if (prop === "get") return async (...a: any[]) => { const r = await v.apply(target, a); if (r) count.docs++; return r; };
      if (prop === "query") return (...a: any[]) => wrapQuery(v.apply(target, a));
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db: wrapped, count };
}

describe("the calls list", () => {
  test("reads who hides once for the whole list", async () => {
    const w = await hideWorld(true);
    const read = async (calls: number) => w.t.run(async (c: any) => {
      for (let i = 0; i < calls; i++) {
        await c.db.insert("transcripts", {
          room_key: `rec:abcdefgh-${7000 + i}`, team_id: w.team, started_by: w.max, status: "ended", started_at: 1000 + i, ended_at: 2000 + i, routes: [], last_seq: 0, rec_shared: true,
          short_id: `cl-${i}`, participants: [{ id: String(w.mia), name: MIA }, { id: String(w.max), name: "Max" }, { id: "dev-1", name: `Mia <${MIA}>` }, { id: "dev-2", name: "someone@elsewhere.dev" }],
        } as any);
      }
      const { db, count } = counting(c.db);
      const answer = await listCallsCore({ ...c, db }, w.max, CALLS);
      return { docs: count.docs, calls: answer.length, text: JSON.stringify(answer) };
    });
    const few = await read(5);
    const out = await read(CALLS - 5);
    console.log(`calls list: ${few.calls} calls read ${few.docs} documents, then ${out.calls} read ${out.docs}`);
    expect(out.calls).toBe(CALLS);
    expect(/mia\.cole/.test(out.text)).toBe(false);
    // Each further call costs the reads of the call itself, not of the people and addresses it names.
    expect(out.docs - few.docs).toBeLessThanOrEqual(2 * (CALLS - 5));
  });
});
