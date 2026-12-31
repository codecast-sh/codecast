// #602: a screen with a known reader names a teammate by what that reader may see: the address of a person who
// hides nothing still shows, and a hider's never does. Before, these screens read "Teammate" for everyone.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { MIA, calledByTeammate, hideWorld } from "./hideEmail.testkit";
import { computePersonDetail } from "./orgPeople";
import { takersOf } from "./priorityHandoff";
import { findMemberByName, personNamer } from "./lib/personNaming";

async function world(hide: boolean) {
  const w = await hideWorld(hide);
  await w.t.run(async (ctx) => {
    await ctx.db.patch(w.team, { features: { chat: true, vault: true, priorities: true } } as any);
  });
  return w;
}

for (const hide of [false, true]) {
  describe(`live screens, Mia ${hide ? "hides" : "shows"} her address`, () => {
    test("the Vault group list names a member", async () => {
      const w = await world(hide);
      await w.t.run(async (ctx) => {
        const g = await ctx.db.insert("team_groups", { team_id: w.team, name: "G", created_by: w.ada, created_at: 1, updated_at: 1 } as any);
        await ctx.db.insert("team_group_members", { group_id: g, team_id: w.team, user_id: w.mia, added_by: w.ada, added_at: 1, created_at: 1 } as any);
      });
      const groups: any[] = await w.as(w.max).query(api.vaultAccess.listGroups, { team_id: w.team });
      expect(groups[0].people[0].name).toBe(calledByTeammate(hide));
    });

    test("opening a direct message names the other person", async () => {
      const w = await world(hide);
      const out: any = await w.as(w.max).mutation(api.chat.openDm, { team_id: w.team, member_ids: [w.mia] } as any);
      expect(out.with).toEqual([calledByTeammate(hide)]);
    });

    test("a person's page names them", async () => {
      const w = await world(hide);
      const detail: any = await w.t.run((ctx) => computePersonDetail(ctx as any, w.max, w.team, w.mia));
      expect(detail.name).toBe(calledByTeammate(hide));
      expect(JSON.stringify(detail).includes(MIA)).toBe(!hide);
    });

    test("the priority hand-off picker names each teammate", async () => {
      const w = await world(hide);
      await w.t.run(async (ctx) => {
        await ctx.db.insert("priorities", { short_id: "pr-1", user_id: w.max, workspace: `team:${w.team}`, title: "x", status: "active", rank: 1, created_at: 1, updated_at: 1 } as any);
      });
      const out: any = await w.t.run((ctx) => takersOf(ctx as any, w.max, "pr-1"));
      expect(out.people.find((p: any) => p._id === String(w.mia)).name).toBe(calledByTeammate(hide));
    });
  });
}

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
