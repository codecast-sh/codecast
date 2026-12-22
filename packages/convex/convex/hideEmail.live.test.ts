// #602: a search by name goes through the reader's namer and looks up a person only when her address can match.
import { describe, expect, test } from "bun:test";
import { hideWorld } from "./hideEmail.testkit";
import { findMemberByName, personNamer } from "./lib/personNaming";

// One namer per request: a search by name reads the memberships of nobody whose address cannot hold the text.
describe("a member search by name", () => {
  test("reads the memberships of a person only when her address holds the text", async () => {
    const w = await hideWorld(false);
    const reads: string[] = [];
    await w.t.run(async (ctx) => {
      const counting = { ...ctx, db: new Proxy(ctx.db, { get: (t: any, k) => (k === "query" ? (table: string) => { reads.push(table); return t.query(table); } : t[k].bind(t)) }) };
      const users = await Promise.all([w.ada, w.max, w.mia].map((id) => ctx.db.get(id)));
      const found = await findMemberByName(personNamer(counting as any, w.max), users as any[], "mia.cole");
      expect(String(found?._id)).toBe(String(w.mia));
      expect(await findMemberByName(personNamer(counting as any, w.max), users as any[], "nobody-called-this")).toBeUndefined();
    });
    expect(reads.filter((t) => t === "team_memberships").length).toBeLessThanOrEqual(2);
  });
});
