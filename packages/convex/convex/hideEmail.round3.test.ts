// #602 round 3: the team proof. A viewer proves a reader is on a team and carries that team's people, and an address
// is given only for one of them. These run each read that holds a proof as a former member and as the owner of
// another team, with the address shown and hidden, and the functions that make a proof from rows a query read.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA, shownToTeammate, calledByTeammate } from "./hideEmail.testkit";
import { emailFor, joinRequestViewer, personNamer, rosterViewer, teamKeyViewer, teamViewer } from "./lib/personNaming";

const FORMER = "former.mate@example.dev";
const CROSS = "cross.owner@example.dev";

/** The world plus a person who left the team (no membership now) and one who owns another team. */
async function worldWithOutsiders(hide: boolean) {
  const w = await hideWorld(hide);
  const ids = await w.t.run(async (ctx) => {
    const former = await ctx.db.insert("users", { email: FORMER } as any);
    const cross = await ctx.db.insert("users", { email: CROSS } as any);
    await ctx.db.insert("team_memberships", { user_id: cross, team_id: w.other, role: "admin", joined_at: 1, visibility: "full" } as any);
    return { former, cross };
  });
  return { ...w, ...ids };
}

for (const hide of [false, true]) {
  describe(`the team proof, Mia ${hide ? "hides" : "shows"} her address`, () => {
    test("the roster gives a former member and another team's owner nothing, and a teammate what the setting allows", async () => {
      const w = await worldWithOutsiders(hide);
      for (const reader of [w.former, w.cross, w.out]) expect(await w.as(reader).query(api.teams.getTeamMembers, { team_id: w.team })).toEqual([]);
      const rows = (await w.as(w.max).query(api.teams.getTeamMembers, { team_id: w.team })) as any[];
      const mia = rows.find((r) => String(r._id) === String(w.mia));
      expect(mia.email ?? null).toBe(shownToTeammate(hide));
      expect(mia.display_name).toBe(calledByTeammate(hide));
    });

    test("the team page's addresses go to a member of that team only, and the admin reads a hidden one", async () => {
      const w = await worldWithOutsiders(hide);
      for (const reader of [w.former, w.cross, w.out]) expect(await w.as(reader).query(api.teamDiscovery.teamPageEmails, { team_id: w.team })).toEqual([]);
      const forMember = (await w.as(w.max).query(api.teamDiscovery.teamPageEmails, { team_id: w.team })) as any[];
      expect(forMember.find((r) => String(r.user_id) === String(w.mia))?.email ?? null).toBe(shownToTeammate(hide));
      const forAdmin = (await w.as(w.ada).query(api.teamDiscovery.teamPageEmails, { team_id: w.team })) as any[];
      expect(forAdmin.find((r) => String(r.user_id) === String(w.mia))?.email).toBe(MIA);
    });

    test("the join request list is an admin's of that team: nobody else reads it, and a hidden address stays hidden", async () => {
      const w = await worldWithOutsiders(hide);
      await w.t.run(async (ctx) => {
        await ctx.db.insert("team_join_requests", { team_id: w.team, user_id: w.mia, status: "pending", created_at: 1 } as any);
        await ctx.db.insert("team_join_requests", { team_id: w.team, user_id: w.former, status: "pending", created_at: 2 } as any);
      });
      for (const reader of [w.former, w.cross, w.out, w.max]) expect(await w.as(reader).query(api.teamDiscovery.pendingRequests, { team_id: w.team })).toEqual([]);
      const rows = (await w.as(w.ada).query(api.teamDiscovery.pendingRequests, { team_id: w.team })) as any[];
      expect(rows.find((r) => String(r.user_id) === String(w.mia)).email ?? null).toBe(shownToTeammate(hide));
      // A person who hides nothing and asked to join is read by the admin as before.
      expect(rows.find((r) => String(r.user_id) === String(w.former)).email).toBe(FORMER);
    });

    test("the namer proves the person it asked about and nobody else", async () => {
      const w = await worldWithOutsiders(hide);
      await w.t.run(async (ctx) => {
        const get = async (id: any) => (await ctx.db.get(id)) as any;
        const [mia, ada, former, cross] = [await get(w.mia), await get(w.ada), await get(w.former), await get(w.cross)];
        const namer = personNamer(ctx, w.max);
        const forMia = await namer.viewer(mia);
        expect(emailFor(mia, forMia)).toBe(shownToTeammate(hide));
        // The proof stands for Mia: it opens no other person's address, a teammate's included.
        expect(emailFor(ada, forMia)).toBeNull();
        expect(emailFor(former, await namer.viewer(former))).toBeNull();
        expect(emailFor(cross, await namer.viewer(cross))).toBeNull();
        // Past the first few people the proof is the reader's rosters: still teammates only.
        const later = personNamer(ctx, w.max);
        for (const p of [mia, ada, former]) await later.viewer(p);
        const fourth = await later.viewer(await get(w.cat));
        expect(emailFor(await get(w.cat), fourth)).toBe(hide ? null : "cat@example.dev");
        expect(emailFor(former, fourth)).toBeNull();
        expect(emailFor(cross, fourth)).toBeNull();
      });
    });
  });
}

describe("the functions that make a proof from rows a query read", () => {
  test("rosterViewer proves only a reader who is on rows of that one team", async () => {
    const w = await worldWithOutsiders(false);
    await w.t.run(async (ctx) => {
      const rows = await ctx.db.query("team_memberships").withIndex("by_team_id", (q) => q.eq("team_id", w.team)).collect();
      const mia = (await ctx.db.get(w.mia)) as any;
      expect(emailFor(mia, rosterViewer(w.max, w.team, rows))).toBe(MIA);
      // A reader who left, another team's owner, and an unresolved reader.
      expect(emailFor(mia, rosterViewer(w.former, w.team, rows))).toBeNull();
      expect(emailFor(mia, rosterViewer(w.cross, w.team, rows))).toBeNull();
      expect(emailFor(mia, rosterViewer(undefined, w.team, rows))).toBeNull();
      // A row of another team among them, or the wrong team named: no proof.
      const other = await ctx.db.query("team_memberships").withIndex("by_team_id", (q) => q.eq("team_id", w.other)).collect();
      expect(emailFor(mia, rosterViewer(w.max, w.team, [...rows, ...other]))).toBeNull();
      expect(emailFor(mia, rosterViewer(w.max, w.other, rows))).toBeNull();
      // The admin flag is never in it: a hidden address stays hidden from an admin reading a roster.
      await ctx.db.patch(w.mia, { hide_email: true });
      expect(emailFor((await ctx.db.get(w.mia)) as any, rosterViewer(w.ada, w.team, rows))).toBeNull();
    });
  });

  test("joinRequestViewer proves an admin of the team, for the pending requests of that team", async () => {
    const w = await worldWithOutsiders(false);
    await w.t.run(async (ctx) => {
      const get = async (id: any) => (await ctx.db.get(id)) as any;
      const [asker, cat] = [await get(w.former), await get(w.cat)];
      const request = (user_id: any, team_id: any, status = "pending") => ({ team_id, user_id, status });
      const rows = [request(w.former, w.team)];
      expect(emailFor(asker, await joinRequestViewer(ctx, w.ada, w.team, rows))).toBe(FORMER);
      // It stands for the people on those requests only.
      expect(emailFor(cat, await joinRequestViewer(ctx, w.ada, w.team, rows))).toBeNull();
      // A member who is no admin, a reader who left, another team's owner: no proof.
      for (const reader of [w.max, w.mia, w.cross, w.out]) expect(emailFor(asker, await joinRequestViewer(ctx, reader, w.team, rows))).toBeNull();
      // A request of another team, or one already decided, is no proof.
      expect(emailFor(asker, await joinRequestViewer(ctx, w.ada, w.team, [request(w.former, w.other)]))).toBeNull();
      expect(emailFor(asker, await joinRequestViewer(ctx, w.ada, w.team, [request(w.former, w.team, "approved")]))).toBeNull();
      // A person who hides stays hidden: it is not the team page.
      await ctx.db.patch(w.former, { hide_email: true });
      expect(emailFor(await get(w.former), await joinRequestViewer(ctx, w.ada, w.team, rows))).toBeNull();
    });
  });

  test("teamKeyViewer reads the team's current members, never a hidden address, and never matches a person", async () => {
    const w = await worldWithOutsiders(false);
    await w.t.run(async (ctx) => {
      const get = async (id: any) => (await ctx.db.get(id)) as any;
      const viewer = await teamKeyViewer(ctx, w.team);
      expect(emailFor(await get(w.mia), viewer)).toBe(MIA);
      expect(emailFor(await get(w.former), viewer)).toBeNull();
      expect(emailFor(await get(w.cross), viewer)).toBeNull();
      // Its reader is the key: no person is it.
      for (const id of [w.mia, w.ada, w.max, w.former, w.cross]) expect(String((viewer as any).userId)).not.toBe(String(id));
      await ctx.db.patch(w.mia, { hide_email: true });
      expect(emailFor(await get(w.mia), viewer)).toBeNull();
      // A member who leaves is out of the next key viewer.
      const left = await ctx.db.query("team_memberships").withIndex("by_user_team", (q) => q.eq("user_id", w.max).eq("team_id", w.team)).first();
      await ctx.db.delete(left!._id);
      expect(emailFor(await get(w.max), await teamKeyViewer(ctx, w.team))).toBeNull();
      // And a viewer proved for the team still opens nothing outside it.
      expect(emailFor(await get(w.cross), await teamViewer(ctx, w.ada, w.team))).toBeNull();
    });
  });
});

describe("the invite mail names the inviter to an outsider", () => {
  for (const hide of [false, true]) {
    test(`an inviter who ${hide ? "hides" : "shows"} their address`, async () => {
      const w = await hideWorld(false);
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.ada, { name: undefined, ...(hide ? { hide_email: true } : {}) } as any);
      });
      await w.as(w.ada).mutation(api.teams.sendInviteEmail, { team_id: w.team, email: "new.person@example.org" });
      const sent = await w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((f: any) => f.args?.[0]).filter((a: any) => a?.to === "new.person@example.org"));
      expect(sent).toHaveLength(1);
      expect(sent[0].inviter_name).toBe("A teammate"); // an outsider gets a chosen name or a login, never any part of an address
      expect(sent[0].inviter_email).toBe(hide ? undefined : "ada.admin@example.dev");
    });
  }
});
