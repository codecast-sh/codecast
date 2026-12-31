// lib/personNaming.ts personNamer: a reader's view of the people a query names, proved on a shared team once per call.
import { describe, expect, test } from "bun:test";
import { personNamer } from "./lib/personNaming";
import { MIA, calledByTeammate, hideWorld, shownToTeammate } from "./hideEmail.testkit";

for (const hide of [false, true]) {
  describe(`personNamer, the address ${hide ? "hidden" : "shown"}`, () => {
    test("a teammate reads her as the helper says, a stranger and nobody read no address", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const mia: any = await ctx.db.get(w.mia);
        const teammate = personNamer(ctx, w.max);
        expect(await teammate.address(mia)).toBe(shownToTeammate(hide));
        expect(await teammate.name(mia)).toBe(calledByTeammate(hide));
        for (const viewer of [w.out, null, undefined]) {
          const namer = personNamer(ctx, viewer);
          expect(await namer.address(mia)).toBeNull();
          expect(await namer.name(mia)).toBe("Teammate");
        }
      });
    });

    test("she reads her own, and a team admin who is not on her page is a teammate like any other", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const mia: any = await ctx.db.get(w.mia);
        expect(await personNamer(ctx, w.mia).address(mia)).toBe(MIA);
        expect(await personNamer(ctx, w.ada).address(mia)).toBe(shownToTeammate(hide));
      });
    });

    test("a display name that is the address counts as the address, the way personNameFor reads it", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.mia, { name: MIA } as any);
        const mia: any = await ctx.db.get(w.mia);
        expect(await personNamer(ctx, w.max).name(mia)).toBe(calledByTeammate(hide));
        expect(await personNamer(ctx, w.out).name(mia)).toBe("Teammate");
        expect(await personNamer(ctx, w.mia).name(mia)).toBe(MIA);
      });
    });

    test("a person who shows a name or a GitHub username is named without reading any membership", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const reads: string[] = [];
        const spy = { db: { query: (t: string) => { reads.push(t); return ctx.db.query(t as any); } } };
        const namer = personNamer(spy, w.max);
        expect(await namer.name(await ctx.db.get(w.cat))).toBe("catgh");
        expect(await namer.name(await ctx.db.get(w.ada))).toBe("Ada");
        expect(reads).toEqual([]);
      });
    });
  });
}
