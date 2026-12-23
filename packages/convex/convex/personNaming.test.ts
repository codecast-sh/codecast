// How a person is named to another viewer, and who may read a hidden email
// (lib/personNaming.ts: never to a viewer outside the person's teams, and never for a person outside the team the
// proof was made for), plus the setting that hides it (users.hide_email).
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { projectCurrentUserMetadata } from "./smallViewContracts";
import { NEUTRAL_TEAMMATE, adminPageViewer, emailFor, emailHidden, personNameFor, teamViewer } from "./lib/personNaming";

const MIA = "mia.cole@example.dev";
const NOBODY = "u_other";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Crew", invite_code: "CREW0001", created_at: 1 } as any);
    const other = await ctx.db.insert("teams", { name: "Else", invite_code: "ELSE0001", created_at: 1 } as any);
    const user = (name: string | undefined, email: string, more: Record<string, unknown> = {}) =>
      ctx.db.insert("users", { ...(name ? { name } : {}), email, ...more } as any);
    const mia = await user(undefined, MIA);
    const admin = await user("Ada", "ada@example.dev");
    const member = await user("Max", "max@example.dev");
    // None of these three is a member of `team`: a person in no team, a former member, and the owner of another team.
    const stranger = await user(undefined, "stan.rowe@example.dev");
    const former = await user(undefined, "fay.long@example.dev");
    const crossOwner = await user(undefined, "cole.park@example.dev");
    const join = (user_id: any, team_id: any, role: "admin" | "member") =>
      ctx.db.insert("team_memberships", { user_id, team_id, role, joined_at: 1 } as any);
    await join(mia, team, "member");
    await join(admin, team, "admin");
    await join(member, team, "member");
    await join(admin, other, "member");
    await join(crossOwner, other, "admin");
    const gone = await join(former, team, "member");
    await ctx.db.delete(gone);
    return { team, other, mia, admin, member, stranger, former, crossOwner };
  });
  const as = (u: any) => t.withIdentity({ subject: `${u}|session` });
  return { t, as, ...ids };
}

/** Runs a body inside one transaction with the rows of the world as the queries would read them, and the proofs the
 *  two functions give. (A proof cannot cross `t.run`: it is not a Convex value.) */
async function withReaders(body: (r: any) => Promise<void> | void) {
  const w = await world();
  await w.t.run(async (ctx) => {
    const row = async (id: any) => (await ctx.db.get(id)) as any;
    const rows = { mia: await row(w.mia), admin: await row(w.admin), member: await row(w.member), stranger: await row(w.stranger), former: await row(w.former), crossOwner: await row(w.crossOwner) };
    await body({
      ...w,
      ctx,
      rows,
      memberViewer: await teamViewer(ctx, w.member, w.team),
      adminViewer: await adminPageViewer(ctx, w.admin, w.team),
      pageMemberViewer: await adminPageViewer(ctx, w.member, w.team),
      strangerViewer: await teamViewer(ctx, w.stranger, w.team),
      crossViewer: await adminPageViewer(ctx, w.crossOwner, w.team),
    });
  });
}
const hidden = (row: any, hide_email: boolean | undefined) => ({ ...row, hide_email });

describe("emailFor", () => {
  test("a person who has not hidden theirs is read by a teammate as before", async () => {
    await withReaders(async ({ rows, memberViewer, ctx }) => {
    expect(emailFor(rows.mia, memberViewer)).toBe(MIA);
    expect(emailFor(hidden(rows.mia, false), memberViewer)).toBe(MIA);
    });
  });

  test("it is never given to a viewer who is not on a team with them, hidden or not", async () => {
    await withReaders(async ({ rows, strangerViewer, crossViewer, ctx }) => {
    for (const hide_email of [true, false, undefined]) {
      const p = hidden(rows.mia, hide_email);
      for (const viewer of [null, undefined, {}, { userId: NOBODY }, { userId: undefined }, strangerViewer, crossViewer]) {
        expect(emailFor(p, viewer)).toBeNull();
      }
    }
    });
  });

  test("a person who hides theirs keeps it from every other viewer, teammates included", async () => {
    await withReaders(async ({ rows, memberViewer, pageMemberViewer, strangerViewer, ctx }) => {
    const hider = hidden(rows.mia, true);
    expect(emailHidden(hider)).toBe(true);
    expect(emailFor(hider, memberViewer)).toBeNull();
    // A member on the team page who is not an admin is a teammate and nothing more.
    expect(emailFor(hider, pageMemberViewer)).toBeNull();
    expect(emailFor(hider, strangerViewer)).toBeNull();
    expect(emailFor(hider, null)).toBeNull();
    });
  });

  test("they still read it themselves, and a team admin reads it on the team page", async () => {
    await withReaders(async ({ rows, mia, adminViewer, ctx }) => {
    const hider = hidden(rows.mia, true);
    expect(emailFor(hider, { userId: mia })).toBe(MIA);
    expect(emailFor(hider, adminViewer)).toBe(MIA);
    expect(emailFor(rows.mia, { userId: mia })).toBe(MIA);
    });
  });

  test("a row with no id is nobody's own, and an unresolved viewer matches nothing", async () => {
    await withReaders(async ({ adminViewer, ctx }) => {
    expect(emailFor({ email: MIA, hide_email: true }, { userId: undefined })).toBeNull();
    expect(emailFor({ _id: undefined, email: MIA }, { userId: undefined })).toBeNull();
    // A row without an id is no member of any team, so not even the admin proof opens it.
    expect(emailFor({ email: MIA, hide_email: true }, adminViewer)).toBeNull();
    });
  });

  test("no email, no row", async () => {
    await withReaders(async ({ rows, memberViewer, ctx }) => {
    expect(emailFor({ ...rows.mia, email: undefined }, memberViewer)).toBeNull();
    expect(emailFor({ ...rows.mia, email: "  " }, memberViewer)).toBeNull();
    expect(emailFor(null, memberViewer)).toBeNull();
    });
  });
});

describe("personNameFor", () => {
  test("a display name wins, trimmed, for every viewer", async () => {
    await withReaders(async ({ rows, strangerViewer, ctx }) => {
    expect(personNameFor({ ...rows.mia, name: " Mia Cole ", github_username: "miac" }, strangerViewer)).toBe("Mia Cole");
    expect(personNameFor({ ...rows.mia, name: "Mia Cole" }, null)).toBe("Mia Cole");
    });
  });

  test("then the GitHub username", async () => {
    await withReaders(async ({ rows, memberViewer, ctx }) => {
    expect(personNameFor({ ...rows.mia, github_username: "miac" }, memberViewer)).toBe("miac");
    expect(personNameFor({ ...rows.mia, name: "   ", github_username: "miac", hide_email: true }, memberViewer)).toBe("miac");
    });
  });

  test("a nameless teammate who has not hidden their email is named by it, as today", async () => {
    await withReaders(async ({ rows, memberViewer, ctx }) => {
    expect(personNameFor(rows.mia, memberViewer)).toBe(MIA);
    });
  });

  test("a nameless person who hides it is the neutral word to a teammate, never the address or its local part", async () => {
    await withReaders(async ({ rows, memberViewer, ctx }) => {
    const name = personNameFor(hidden(rows.mia, true), memberViewer);
    expect(name).toBe(NEUTRAL_TEAMMATE);
    expect(name).toBe("Teammate");
    expect(name).not.toContain("mia");
    });
  });

  test("a viewer who is not on a team with them never gets an address, and a null viewer gets none of a person who hides it", async () => {
    await withReaders(async ({ rows, strangerViewer, crossViewer, ctx }) => {
    for (const hide_email of [true, false, undefined]) {
      for (const viewer of [{}, { userId: NOBODY }, strangerViewer, crossViewer, ...(hide_email === true ? [null, undefined] : [])]) {
        const name = personNameFor(hidden(rows.mia, hide_email), viewer);
        expect(name).toBe("Teammate");
        expect(name).not.toContain("@");
        expect(name).not.toContain("mia");
      }
    }
    });
  });

  test("with no viewer, text stored for nobody in particular names a person who hides nothing as it did before", async () => {
    await withReaders(async ({ rows, ctx }) => {
    for (const hide_email of [false, undefined]) {
      expect(personNameFor(hidden(rows.mia, hide_email), null)).toBe(MIA);
      expect(personNameFor({ ...hidden(rows.mia, hide_email), github_username: "miac" }, null)).toBe("miac");
      expect(personNameFor({ ...hidden(rows.mia, hide_email), name: MIA }, undefined)).toBe(MIA);
    }
    });
  });

  test("the person themselves is never the neutral word, even when their name is an address and their row holds no email", async () => {
    await withReaders(async ({ rows, mia, memberViewer, ctx }) => {
    const signedUp = { ...rows.mia, name: MIA, email: undefined };
    expect(personNameFor(signedUp, { userId: mia })).toBe(MIA);
    // A teammate still gets no address out of it: the same row is the neutral word to them.
    expect(personNameFor(signedUp, memberViewer)).toBe(NEUTRAL_TEAMMATE);
    });
  });

  test("the person themselves and a team admin on the team page read the address", async () => {
    await withReaders(async ({ rows, mia, adminViewer, ctx }) => {
    const hider = hidden(rows.mia, true);
    expect(personNameFor(hider, { userId: mia })).toBe(MIA);
    expect(personNameFor(hider, adminViewer)).toBe(MIA);
    });
  });

  test("a person with a name is the name for everybody, hiding or not", async () => {
    await withReaders(async ({ rows, memberViewer, adminViewer, strangerViewer, ctx }) => {
    for (const hide_email of [true, false, undefined]) {
      for (const viewer of [null, strangerViewer, memberViewer, adminViewer]) {
        expect(personNameFor({ ...rows.mia, name: "Mia Cole", hide_email }, viewer)).toBe("Mia Cole");
      }
    }
    });
  });

  test("a display name that is an address is no name to a viewer who may not read the address", async () => {
    await withReaders(async ({ rows, mia, memberViewer, adminViewer, strangerViewer, crossViewer }) => {
      const named = { ...rows.mia, name: MIA };
      // a null viewer, a stranger, another team's owner and a teammate of a person who hides it
      for (const viewer of [{}, strangerViewer, crossViewer]) {
        expect(personNameFor(named, viewer)).toBe("Teammate");
        expect(personNameFor({ ...named, hide_email: true }, viewer)).toBe("Teammate");
      }
      expect(personNameFor({ ...named, hide_email: true }, null)).toBe("Teammate");
      expect(personNameFor({ ...named, hide_email: true }, undefined)).toBe("Teammate");
      expect(personNameFor({ ...named, hide_email: true }, memberViewer)).toBe("Teammate");
      expect(personNameFor({ ...named, hide_email: true, github_username: "miac" }, memberViewer)).toBe("miac");
      expect(personNameFor({ ...named, github_username: "miac" }, strangerViewer)).toBe("miac");
      // the person and a viewer with a proof for them keep today's result
      expect(personNameFor({ ...named, hide_email: true }, { userId: mia })).toBe(MIA);
      expect(personNameFor({ ...named, hide_email: true }, adminViewer)).toBe(MIA);
      expect(personNameFor(named, memberViewer)).toBe(MIA);
    });
  });

  test("nobody at all is the neutral word", async () => {
    await withReaders(async ({ memberViewer, ctx }) => {
    expect(personNameFor(null, memberViewer)).toBe("Teammate");
    expect(personNameFor({}, memberViewer)).toBe("Teammate");
    });
  });
});

describe("teamViewer and adminPageViewer", () => {
  test("only a member of the listed team gets a proof, and only an admin of it a page that opens hidden addresses", async () => {
    await withReaders(async ({ team, other, mia, admin, member, rows, ctx }) => {
    const hider = hidden(rows.mia, true);
    // A member's proof opens a teammate's address, not a hidden one.
    const m = await teamViewer(ctx, member, team);
    expect(emailFor(rows.mia, m)).toBe(MIA);
    expect(emailFor(hider, m)).toBeNull();
    const page = await adminPageViewer(ctx, admin, team);
    expect(emailFor(hider, page)).toBe(MIA);
    expect(emailFor(hider, await adminPageViewer(ctx, member, team))).toBeNull();
    // The same people asked about a team they are not in, or nobody, get no proof at all.
    expect(await teamViewer(ctx, mia, other)).toEqual({ userId: mia });
    expect(await adminPageViewer(ctx, mia, other)).toEqual({ userId: mia });
    expect(await adminPageViewer(ctx, null, team)).toEqual({ userId: null });
    expect(await teamViewer(ctx, null, team)).toEqual({ userId: null });
    expect(await teamViewer(ctx, member, null)).toEqual({ userId: member });
    });
  });

  test("a teammate reads an address that is not hidden, a viewer outside the team does not", async () => {
    await withReaders(async ({ team, other, mia, member, ctx }) => {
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
    await withReaders(async ({ team, mia, admin, member, ctx }) => {
    await ctx.db.patch(mia, { hide_email: true });
    const row = await ctx.db.get(mia);
    expect(emailFor(row, await adminPageViewer(ctx, admin, team))).toBe(MIA);
    expect(emailFor(row, await adminPageViewer(ctx, member, team))).toBeNull();
    expect(emailFor(row, await teamViewer(ctx, member, team))).toBeNull();
    expect(emailFor(row, await adminPageViewer(ctx, mia, team))).toBe(MIA);
    });
  });

  test("a viewer of a team never reads a person outside that team, with either viewer, hidden or not", async () => {
    await withReaders(async ({ team, admin, member, rows, ctx }) => {
    const viewers = [await teamViewer(ctx, member, team), await adminPageViewer(ctx, admin, team), await adminPageViewer(ctx, member, team)];
    // a stranger in no team, a former member, the owner of another team
    for (const outside of [rows.stranger, rows.former, rows.crossOwner]) {
      for (const hide_email of [true, false, undefined]) {
        for (const viewer of viewers) {
          expect(emailFor(hidden(outside, hide_email), viewer)).toBeNull();
          expect(personNameFor(hidden(outside, hide_email), viewer)).toBe("Teammate");
        }
      }
    }
    // The admin is an admin of this team only: on a row of the other team's owner, the page stays shut.
    expect(emailFor(hidden(rows.crossOwner, true), viewers[1])).toBeNull();
    });
  });

  test("a hand-written viewer, a copy of a real proof and a proof made for another reader give no address", async () => {
    await withReaders(async ({ team, admin, member, mia, rows, ctx }) => {
    const real: any = await adminPageViewer(ctx, admin, team);
    expect(emailFor(rows.mia, real)).toBe(MIA);
    const forged: any[] = [
      { userId: member, sharesTeam: true },
      { userId: member, sharesTeam: true, teamAdminPage: true },
      { userId: member, proof: {} },
      { userId: member, proof: { members: [String(mia)], adminPage: true } },
      { userId: member, proof: { ...real.proof } },
      { userId: member, proof: Object.create(real.proof) },
      { ...real, proof: JSON.parse(JSON.stringify(real.proof)) },
      { userId: member, proof: "proof" },
      // a real admin proof is the admin's own: handed to someone else it proves nothing
      { userId: member, proof: real.proof },
      { proof: real.proof },
    ];
    for (const viewer of forged) {
      expect(emailFor(rows.mia, viewer)).toBeNull();
      expect(emailFor(hidden(rows.mia, true), viewer)).toBeNull();
      expect(personNameFor(rows.mia, viewer)).toBe("Teammate");
    }
    // Copying the viewer itself keeps the real proof, which is still the admin's own.
    expect(emailFor(hidden(rows.mia, true), { ...real })).toBe(MIA);
    });
  });
});

describe("users.updatePrivacySettings hide_email", () => {
  test("turning it on stores it, off after on stores false, and an absent field stays absent", async () => {
    const { t, as, mia } = await world();
    const read = async () => (await t.run((ctx) => ctx.db.get(mia)) as any);
    expect(emailHidden(await read())).toBe(false);
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect("hide_email" in (await read())).toBe(false);
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect((await read()).hide_email).toBe(true);
    expect(emailHidden(await read())).toBe(true);
    await as(mia).mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect((await read()).hide_email).toBe(false);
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
