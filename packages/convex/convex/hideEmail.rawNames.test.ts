// #602: no query returns a hidden address through the `name` column either. Sign-in fills the display name with the
// address for some accounts, and the answers that carried the column as it is (rosters, owners, authors, comments,
// mention lookups) read it through `nameColumn` now. An ordinary name is the same for everybody, a missing name stays
// missing, and the person reads her own name as she stored it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { computeScopeFeed } from "./org";
import { nameColumn, nameColumnFor, namerFor } from "./lib/personNaming";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);
const ODD = "mia.k-7";
const ODD_ADDRESS = `${ODD}@example.dev`;

/** Mia's row as the sign-in or her own edit left it: `name` set, and her address when it differs. */
async function world(hide: boolean, name: string | undefined, email = MIA) {
  const w = await hideWorld(hide);
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name, email }));
  return w;
}
const members = (w: any, who: any) => w.as(who).query(api.users.getTeamMembers, { team_id: w.team });
const teamMembers = (w: any, who: any) => w.as(who).query(api.teams.getTeamMembers, { team_id: w.team });
const nameOf = (rows: any[], id: any) => rows.find((r) => String(r._id ?? r.user_id ?? r.id) === String(id))?.name;

describe("the projection of a name column", () => {
  test("an ordinary name is the same to everybody, hidden or not, and a missing name stays missing", async () => {
    const w = await world(true, "Mia");
    const [teammate, self, stranger] = await w.t.run(async (ctx: any) => {
      const row = await ctx.db.get(w.mia);
      return [await nameColumn(namerFor(ctx, w.max), row), await nameColumn(namerFor(ctx, w.mia), row), await nameColumn(namerFor(ctx, w.out), row)];
    });
    expect([teammate, self, stranger]).toEqual(["Mia", "Mia", "Mia"]);
    const none = await world(true, undefined);
    const missing = await none.t.run(async (ctx: any) => nameColumn(namerFor(ctx, none.max), await ctx.db.get(none.mia)));
    expect(missing ?? undefined).toBeUndefined();
  });

  test("a name that is her address reads as the neutral word to a teammate and as it is to her", async () => {
    const w = await world(true, MIA);
    const out = await w.t.run(async (ctx: any) => {
      const row = await ctx.db.get(w.mia);
      return { teammate: await nameColumn(namerFor(ctx, w.max), row), self: await nameColumn(namerFor(ctx, w.mia), row), stranger: await nameColumn(namerFor(ctx, w.out), row), sync: nameColumnFor(row, null) };
    });
    expect(out.self).toBe(MIA);
    for (const shown of [out.teammate, out.stranger, out.sync]) expect(shown).toBe("Teammate");
  });

  test("an odd local part she hides is no name either, and the same text of someone who shows it is left alone", async () => {
    const hidden = await world(true, ODD, ODD_ADDRESS);
    const shown = await world(false, ODD, ODD_ADDRESS);
    const read = (w: any) => w.t.run(async (ctx: any) => nameColumn(namerFor(ctx, w.max), await ctx.db.get(w.mia)));
    expect(await read(hidden)).toBe("Teammate");
    expect(await read(shown)).toBe(ODD);
  });
});

describe("a roster", () => {
  for (const [label, name, email] of [["her address", MIA, MIA], ["an odd local part", ODD, ODD_ADDRESS]] as const) {
    test(`names her by no address when her name is ${label}, and she reads her own name`, async () => {
      const w = await world(true, name, email);
      for (const roster of [members, teamMembers]) {
        const asMax = await roster(w, w.max);
        expect(JSON.stringify(asMax)).not.toContain(name.split("@")[0]);
        expect(nameOf(asMax, w.mia)).toBe("Teammate");
        const asSelf = await roster(w, w.mia);
        expect(nameOf(asSelf, w.mia)).toBe(name);
      }
    });
  }

  test("is the same as before when she shows her address, and an ordinary name is untouched", async () => {
    const w = await world(false, MIA);
    for (const roster of [members, teamMembers]) {
      const rows = await roster(w, w.max);
      expect(nameOf(rows, w.mia)).toBe(MIA);
      expect(nameOf(rows, w.ada)).toBe("Ada");
    }
    const hiding = await world(true, MIA);
    for (const roster of [members, teamMembers]) expect(nameOf(await roster(hiding, hiding.max), hiding.ada)).toBe("Ada");
  });

  test("keeps a missing name missing, so the client falls back as it did", async () => {
    const w = await world(true, undefined);
    const rows = await members(w, w.max);
    expect(rows.find((r: any) => String(r._id) === String(w.mia))?.name).toBeUndefined();
  });
});

describe("the mention lookup", () => {
  test("matches and labels a person by the name a reader may read, never by her address", async () => {
    const w = await world(true, MIA);
    const asMax = await w.as(w.max).query(api.docs.mentionSearch, { query: "mia", types: ["person"], teamId: String(w.team) });
    expect(JSON.stringify(asMax)).not.toMatch(/mia\.cole/i);
    expect(asMax.filter((r: any) => r.type === "person").map((r: any) => String(r.id))).not.toContain(String(w.mia));
    const byWord = await w.as(w.max).query(api.docs.mentionSearch, { query: "teammate", types: ["person"], teamId: String(w.team) });
    expect(byWord.find((r: any) => String(r.id) === String(w.mia))?.label).toBe("Teammate");
    const asSelf = await w.as(w.mia).query(api.docs.mentionSearch, { query: "mia", types: ["person"], teamId: String(w.team) });
    expect(asSelf.find((r: any) => String(r.id) === String(w.mia))?.label).toBe(MIA);
  });
});

describe("the org feed", () => {
  const actors = (w: any) => w.t.run(async (ctx: any) => {
    const now = Date.now();
    await ctx.db.patch(w.team, { features: { calls: true, org: true } });
    await ctx.db.insert("transcripts", { room_key: "team:x", team_id: w.team, started_by: w.mia, status: "ended", started_at: now, routes: [], last_seq: 0, title: "about in-77", participants: [{ id: String(w.max), name: "Max" }] });
    const scope = { userId: w.max, teamId: w.team, scope: { project_ids: [], plan_ids: [] }, tasks: [], plans: [], sessions: [], docs: [], projects: [], initiatives: [{ short_id: "in-77", title: "Goal seventy" }] };
    return (await computeScopeFeed(ctx, scope as any, { now: Date.now(), kinds: ["call"] as any })).rows.map((r: any) => r.actor?.name);
  });

  test("names an actor whose name is her address by the neutral word, and an ordinary name as it is", async () => {
    expect(await actors(await world(true, MIA))).toEqual(["Teammate"]);
    expect(await actors(await world(true, "Mia"))).toEqual(["Mia"]);
    expect(await actors(await world(false, MIA))).toEqual([MIA]);
  });
});
