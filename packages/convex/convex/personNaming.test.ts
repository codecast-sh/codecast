// How a person is named to another viewer, and who may read a hidden email
// (lib/personNaming.ts: never to a viewer outside the person's teams), plus the setting that hides it (users.hide_email).
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { projectCurrentUserMetadata } from "./smallViewContracts";
import { NEUTRAL_TEAMMATE, adminPageViewer, emailFor, emailHidden, personNameFor, teamViewer } from "./lib/personNaming";

const MIA = "mia.cole@example.dev";
const person = (over: Record<string, unknown> = {}) => ({ _id: "u_mia", email: MIA, ...over });
// Who is reading: someone on no shared team, a teammate, a team admin on the team page, the person.
const stranger = { userId: "u_other" };
const teammate = { userId: "u_other", sharesTeam: true };
const admin = { userId: "u_other", sharesTeam: true, teamAdminPage: true };

describe("emailFor", () => {
  test("a person who has not hidden theirs is read by a teammate as before", () => {
    expect(emailFor(person(), teammate)).toBe(MIA);
    expect(emailFor(person({ hide_email: false }), teammate)).toBe(MIA);
  });

  test("it is never given to a viewer who is not on a team with them, hidden or not", () => {
    for (const hide_email of [true, false, undefined]) {
      const p = person({ hide_email });
      expect(emailFor(p, null)).toBeNull();
      expect(emailFor(p, undefined)).toBeNull();
      expect(emailFor(p, {})).toBeNull();
      expect(emailFor(p, stranger)).toBeNull();
      expect(emailFor(p, { userId: undefined, sharesTeam: false })).toBeNull();
      expect(emailFor(p, { userId: "u_other", sharesTeam: false })).toBeNull();
    }
  });

  test("a person who hides theirs keeps it from every other viewer, teammates included", () => {
    const hider = person({ hide_email: true });
    expect(emailHidden(hider)).toBe(true);
    expect(emailFor(hider, teammate)).toBeNull();
    expect(emailFor(hider, stranger)).toBeNull();
    expect(emailFor(hider, null)).toBeNull();
    // Being an admin somewhere else is not the team page.
    expect(emailFor(hider, { userId: "u_other", sharesTeam: true, teamAdminPage: false })).toBeNull();
  });

  test("they still read it themselves, and a team admin reads it on the team page", () => {
    const hider = person({ hide_email: true });
    expect(emailFor(hider, { userId: "u_mia" })).toBe(MIA);
    expect(emailFor(hider, admin)).toBe(MIA);
    expect(emailFor(person(), { userId: "u_mia" })).toBe(MIA);
  });

  test("a row with no id is nobody's own, and an unresolved viewer matches nothing", () => {
    expect(emailFor({ email: MIA, hide_email: true }, { userId: undefined })).toBeNull();
    expect(emailFor({ _id: undefined, email: MIA }, { userId: undefined })).toBeNull();
  });

  test("no email, no row", () => {
    expect(emailFor(person({ email: undefined }), teammate)).toBeNull();
    expect(emailFor(person({ email: "  " }), teammate)).toBeNull();
    expect(emailFor(null, teammate)).toBeNull();
  });
});

describe("personNameFor", () => {
  test("a display name wins, trimmed, for every viewer", () => {
    expect(personNameFor(person({ name: " Mia Cole ", github_username: "miac" }), stranger)).toBe("Mia Cole");
    expect(personNameFor(person({ name: "Mia Cole" }), null)).toBe("Mia Cole");
  });

  test("then the GitHub username", () => {
    expect(personNameFor(person({ github_username: "miac" }), teammate)).toBe("miac");
    expect(personNameFor(person({ name: "   ", github_username: "miac", hide_email: true }), teammate)).toBe("miac");
  });

  test("a nameless teammate who has not hidden their email is named by it, as today", () => {
    expect(personNameFor(person(), teammate)).toBe(MIA);
  });

  test("a nameless person who hides it is the neutral word to a teammate, never the address or its local part", () => {
    const name = personNameFor(person({ hide_email: true }), teammate);
    expect(name).toBe(NEUTRAL_TEAMMATE);
    expect(name).toBe("Teammate");
    expect(name).not.toContain("mia");
  });

  test("a viewer who is not on a team with them, and a null viewer, never get an address", () => {
    for (const hide_email of [true, false, undefined]) {
      for (const viewer of [null, undefined, {}, stranger, { userId: "u_other", sharesTeam: false }]) {
        const name = personNameFor(person({ hide_email }), viewer);
        expect(name).toBe("Teammate");
        expect(name).not.toContain("@");
        expect(name).not.toContain("mia");
      }
    }
  });

  test("the person themselves and a team admin on the team page read the address", () => {
    const hider = person({ hide_email: true });
    expect(personNameFor(hider, { userId: "u_mia" })).toBe(MIA);
    expect(personNameFor(hider, admin)).toBe(MIA);
  });

  test("a person with a name is the name for everybody, hiding or not", () => {
    for (const hide_email of [true, false, undefined]) {
      for (const viewer of [null, stranger, teammate, admin]) {
        expect(personNameFor(person({ name: "Mia Cole", hide_email }), viewer)).toBe("Mia Cole");
      }
    }
  });

  test("nobody at all is the neutral word", () => {
    expect(personNameFor(null, teammate)).toBe("Teammate");
    expect(personNameFor({}, teammate)).toBe("Teammate");
  });
});

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW0001", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Else", invite_code: "ELSE0001", created_at: 1 } as any);
    const mia = await ctx.db.insert("users", { email: MIA } as any);
    const admin = await ctx.db.insert("users", { name: "Ada", email: "ada@example.dev" } as any);
    const member = await ctx.db.insert("users", { name: "Max", email: "max@example.dev" } as any);
    const join = (user_id: any, team_id: any, role: "admin" | "member") =>
      ctx.db.insert("team_memberships", { user_id, team_id, role, joined_at: 1 } as any);
    await join(mia, team, "member");
    await join(admin, team, "admin");
    await join(member, team, "member");
    await join(admin, other, "member");
    return { team, other, mia, admin, member };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

describe("teamViewer and adminPageViewer", () => {
  test("a member of the listed team shares it, an admin of it is also the team page, anyone else is neither", async () => {
    const { t, team, other, mia, admin, member } = await world();
    await t.run(async (ctx) => {
      expect(await adminPageViewer(ctx, admin, team)).toEqual({ userId: admin, sharesTeam: true, teamAdminPage: true });
      expect(await adminPageViewer(ctx, member, team)).toEqual({ userId: member, sharesTeam: true, teamAdminPage: false });
      // An admin of another team, or a member of this one, gets nothing extra.
      expect(await adminPageViewer(ctx, mia, other)).toEqual({ userId: mia, sharesTeam: false, teamAdminPage: false });
      expect((await adminPageViewer(ctx, admin, other))?.teamAdminPage).toBe(false);
      expect(await adminPageViewer(ctx, null, team)).toEqual({ userId: null });
      expect(await teamViewer(ctx, member, team)).toEqual({ userId: member, sharesTeam: true });
      expect(await teamViewer(ctx, mia, other)).toEqual({ userId: mia, sharesTeam: false });
      expect(await teamViewer(ctx, null, team)).toEqual({ userId: null });
    });
  });

  test("a teammate reads an address that is not hidden, a viewer outside the team does not", async () => {
    const { t, team, other, mia, member } = await world();
    await t.run(async (ctx) => {
      const row = await ctx.db.get(mia);
      expect(emailFor(row, await teamViewer(ctx, member, team))).toBe(MIA);
      expect(personNameFor(row, await teamViewer(ctx, member, team))).toBe(MIA);
      const outsider = await ctx.db.insert("users", { name: "Out", email: "out@example.dev" } as any);
      expect(emailFor(row, await teamViewer(ctx, outsider, team))).toBeNull();
      expect(personNameFor(row, await teamViewer(ctx, outsider, team))).toBe("Teammate");
      expect(emailFor(row, await teamViewer(ctx, member, other))).toBeNull();
    });
  });

  test("it opens a hidden email for the admin and for nobody else", async () => {
    const { t, team, mia, admin, member } = await world();
    await t.run(async (ctx) => {
      await ctx.db.patch(mia, { hide_email: true });
      const row = await ctx.db.get(mia);
      expect(emailFor(row, await adminPageViewer(ctx, admin, team))).toBe(MIA);
      expect(emailFor(row, await adminPageViewer(ctx, member, team))).toBeNull();
      expect(emailFor(row, await teamViewer(ctx, member, team))).toBeNull();
      expect(emailFor(row, await adminPageViewer(ctx, mia, team))).toBe(MIA);
    });
  });
});

describe("users.updatePrivacySettings hide_email", () => {
  test("turning it on stores it, off clears it, and an absent field is off", async () => {
    const { t, as, mia } = await world();
    const read = async () => (await t.run((ctx) => ctx.db.get(mia)) as any);
    expect(emailHidden(await read())).toBe(false);
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect((await read()).hide_email).toBe(true);
    expect(emailHidden(await read())).toBe(true);
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect("hide_email" in (await read())).toBe(false);
    expect(emailHidden(await read())).toBe(false);
  });

  test("it changes nothing else, and leaving it out keeps it", async () => {
    const { t, as, mia } = await world();
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_activity: true });
    const row: any = await t.run((ctx) => ctx.db.get(mia));
    expect(row).toMatchObject({ hide_email: true, hide_activity: true, email: MIA });
  });

  test("it is the signed-in person's own setting: nobody else's row changes", async () => {
    const { t, as, mia, member } = await world();
    await as(member).mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect(((await t.run((ctx) => ctx.db.get(mia))) as any).hide_email).toBeUndefined();
    expect(((await t.run((ctx) => ctx.db.get(member))) as any).hide_email).toBe(true);
  });

  test("a signed-out caller is refused", async () => {
    const { t } = await world();
    await expect(t.mutation(api.users.updatePrivacySettings, { hide_email: true })).rejects.toThrow("Not authenticated");
  });

  test("the current-user projection carries it for the settings screens, and only when set", async () => {
    expect(projectCurrentUserMetadata({ _id: "u1", hide_email: true })).toMatchObject({ hide_email: true });
    expect("hide_email" in projectCurrentUserMetadata({ _id: "u1" })).toBe(false);
  });
});
