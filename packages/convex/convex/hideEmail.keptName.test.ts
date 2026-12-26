// Turning hiding on can replace a name that spells an address, and turning it off puts that name back (lib/personNaming.settleName),
// unless the person chose another name since. The name that was kept spells an address, so no answer carries it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { publicPersonName, settleName, spellsAddress, NEUTRAL_TEAMMATE } from "./lib/personNaming";

setDefaultTimeout(60_000);

async function person(over: Record<string, unknown>) {
  const t = convexTest(schema, allModules);
  const id = await t.run((ctx: any) => ctx.db.insert("users", over as any));
  const me = t.withIdentity({ subject: `${id}|session` });
  const read = async (): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  const hide = (on: boolean) => me.mutation(api.users.updatePrivacySettings, { hide_email: on });
  return { t, id, me, read, hide };
}

describe("the name that hiding replaced comes back when hiding goes off", () => {
  for (const [email, name, replaced] of [
    ["mia@acme.dev", "mia", NEUTRAL_TEAMMATE],
    ["jp2@x.dev", "JP2", NEUTRAL_TEAMMATE],
  ] as const) {
    test(`${name} on ${email}`, async () => {
      const p = await person({ email, name });
      expect(await p.hide(true)).toEqual({ name: replaced, name_changed: true });
      expect((await p.read()).name).toBe(replaced);
      expect(await p.hide(false)).toEqual({ name, name_changed: true });
      const row = await p.read();
      expect(row.name).toBe(name);
      expect(row.hidden_name).toBeUndefined();
    });
  }

  test("a name with an @ that is no address stays as it is, both ways", async () => {
    const p = await person({ email: "mia.cole@acme.dev", name: "Mia @ Acme" });
    expect(await p.hide(true)).toEqual({ name: "Mia @ Acme", name_changed: false });
    expect(await p.hide(false)).toEqual({ name: "Mia @ Acme", name_changed: false });
    expect((await p.read()).hidden_name).toBeUndefined();
  });

  for (const name of ["@mia.cole", "mia.cole @", "mia.cole @ acme", "mia.cole＠"]) {
    test(`${name} beside a bare @ is replaced when hiding goes on, and comes back when it goes off`, async () => {
      const p = await person({ email: "mia.cole@acme.dev", name });
      expect(await p.hide(true)).toEqual({ name: NEUTRAL_TEAMMATE, name_changed: true });
      expect(await p.hide(false)).toEqual({ name, name_changed: true });
    });
  }

  test("a name chosen while hidden is not written over, through the profile or any other write", async () => {
    const p = await person({ email: "mia@acme.dev", name: "mia" });
    await p.hide(true);
    await p.me.mutation(api.users.updateProfile, { name: "Mia C." });
    expect((await p.read()).hidden_name).toBeUndefined();
    expect(await p.hide(false)).toEqual({ name: "Mia C.", name_changed: false });
    // A writer that did not clear the kept name: the name stored is no longer the one written, so it stays.
    const q = await person({ email: "mia@acme.dev", name: "mia" });
    await q.hide(true);
    await q.t.run((ctx: any) => ctx.db.patch(q.id, { name: "Other Name" }));
    expect(await q.hide(false)).toEqual({ name: "Other Name", name_changed: false });
    expect((await q.read()).hidden_name).toBeUndefined();
  });

  test("saving the profile form for another field, which sends the replaced name along, keeps the old name", async () => {
    const p = await person({ email: "mia@acme.dev", name: "mia" });
    await p.hide(true);
    await p.me.mutation(api.users.updateProfile, { name: NEUTRAL_TEAMMATE, bio: "Hello" });
    expect((await p.read()).hidden_name).toEqual({ kept: "mia", written: NEUTRAL_TEAMMATE });
    expect(await p.hide(false)).toEqual({ name: "mia", name_changed: true });
  });

  test("turning it off with nothing kept changes nothing", async () => {
    const p = await person({ email: "mia@acme.dev", name: "Mia Cole" });
    expect(await p.hide(true)).toEqual({ name: "Mia Cole", name_changed: false });
    expect(await p.hide(false)).toEqual({ name: "Mia Cole", name_changed: false });
    expect((await p.read()).hidden_name).toBeUndefined();
  });

  test("a second replacement while hidden keeps the first name", async () => {
    const p = await person({ email: "mia@acme.dev", name: "mia", github_username: "miacole" });
    await p.hide(true);
    expect((await p.read()).name).toBe("miacole");
    await p.t.run((ctx: any) => ctx.db.patch(p.id, { email: "miacole@acme.dev" }));
    await p.t.run((ctx: any) => settleName(ctx, p.id));
    const row = await p.read();
    expect(row.name).toBe(NEUTRAL_TEAMMATE);
    expect(row.hidden_name).toEqual({ kept: "mia", written: NEUTRAL_TEAMMATE });
    await p.t.run((ctx: any) => settleName(ctx, p.id));
    expect((await p.read()).hidden_name?.kept).toBe("mia");
    expect(await p.hide(false)).toEqual({ name: "mia", name_changed: true });
  });
});

describe("the kept name is in no answer", () => {
  test("not in the person's own user, nor in the principal view", async () => {
    const p = await person({ email: "mia.cole@acme.dev", name: "mia.cole" });
    await p.hide(true);
    expect((await p.read()).hidden_name).toEqual({ kept: "mia.cole", written: NEUTRAL_TEAMMATE });
    for (const answer of [await p.me.query(api.users.getCurrentUser, {}), await p.me.query(api.users.getCurrentUserV2, {})]) {
      const text = JSON.stringify(answer);
      expect(text).not.toContain("hidden_name");
      expect(text).not.toContain("\"kept\"");
      expect(text).not.toMatch(/"name":"mia\.cole"/);
    }
  });
});

describe("what spells an address", () => {
  test("an @ makes an address only with the shape of one, or the person's own address spaced out", () => {
    const p = { email: "mia.cole@acme.dev" };
    for (const n of ["Mia @ Acme", "@mia", "mia @"]) expect(spellsAddress(p, n)).toBe(false);
    for (const n of ["mia.cole@acme.dev", "mia.cole＠acme.dev", "mia.cole @ acme.dev", "mia . cole @ acme . dev", "x@y", "mia\u200b.cole@acme.dev"]) expect(spellsAddress(p, n)).toBe(true);
  });

  test("a bare @ beside the part before their @ still spells it, and a name with an @ in it stays a name", () => {
    const p = { email: "mia.cole@acme.dev", alternate_emails: ["m.cole+work@old.example"] };
    const spelled = [
      "@mia.cole", "mia.cole@", "mia.cole @", "mia.cole @ acme", "mia.cole＠", "＠mia.cole", "MIA.COLE @ Acme",
      "mia . cole @", "@ mia . cole", "mia\u200b.cole @ acme", "@m.cole", "m.cole+work @", "@m.cole+work", "mia.cole @ acme @",
    ];
    for (const n of spelled) expect([n, spellsAddress(p, n)]).toEqual([n, true]);
    const names = ["Mia @ Acme", "@mia", "mia @", "Mia Cole @ Acme", "@Mia", "Mia@", "@ Acme", "Acme @ Mia", "mia @ cole", "@", "＠", " @ "];
    for (const n of names) expect([n, spellsAddress(p, n)]).toEqual([n, false]);
  });

  test("a name that is a lone @ or a zero-width space is no name: the GitHub login is shown", () => {
    for (const name of ["@", "＠", "\u200b", " @ ", "@\u200b"]) {
      expect([name, publicPersonName({ name, github_username: "miacole", email: "mia.cole@acme.dev" })]).toEqual([name, "miacole"]);
      expect([name, publicPersonName({ name, email: "mia.cole@acme.dev" })]).toEqual([name, null]);
    }
    for (const name of ["🦊", "...", "Mia @ Acme", "Мия"]) expect(publicPersonName({ name, github_username: "miacole", email: "mia.cole@acme.dev" })).toBe(name);
  });
});
