// While a person hides their address their stored display name never spells one of theirs: not the address, not another
// of theirs, not the part before the @. The name is fixed where it is written (lib/personNaming `settleName`), by turning
// the setting on and by every later writer, so the queries that return the raw name need no mask of their own.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { sha256Hex } from "./lib/hash";
import { codecastAuthConfig } from "./auth";
import { loginFor, personNameFor, settleName, spellsAddress, NEUTRAL_TEAMMATE } from "./lib/personNaming";

setDefaultTimeout(60_000);
const ME = "mia.cole@example.dev";
const ALT = "m.cole@home.example";

async function person(over: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const id = await t.run((ctx: any) => ctx.db.insert("users", { email: ME, alternate_emails: [ALT], ...over } as any));
  const me = t.withIdentity({ subject: `${id}|session` });
  const read = async (): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  return { t, id, me, read };
}

describe("the rule", () => {
  test("an address, another of theirs, the part before the @ and a trivial spelling of one spell an address, a name does not", () => {
    const p = { email: ME, alternate_emails: [ALT] };
    for (const n of [ME, ALT, "someone@else.dev", "@mia", "mia.cole", "Mia.Cole", " m.cole ", "pool-mia.cole", "pool-mia.cole-2"]) expect(spellsAddress(p, n)).toBe(true);
    for (const n of ["Mia Cole", "Mia", "mia.col", undefined, "", "  "]) expect(spellsAddress(p, n)).toBe(false);
  });

  test("the part before a +, a spelling with an apostrophe or an accent, zero-width characters and edge punctuation spell an address, a name with a space does not", () => {
    const p = { email: "mia.cole+work@example.dev" };
    for (const n of ["mia＠else.dev", "mia.cole+work", "mia.cole", "Mia.Cole+Work", "mia.cole\u200b", "mi\u200ba.cole", ".mia.cole.", "(mia.cole)", "-mia.cole-", "pool-mia.cole+work-2", "mia.cole+work, "]) expect(spellsAddress(p, n)).toBe(true);
    for (const n of ["Mia Cole", "mia cole", "Mia Cole+Work", "mia.cole work", "mia+work cole"]) expect(spellsAddress(p, n)).toBe(false);
    const o = { email: "o'brien@example.dev", alternate_emails: ["mía.perez@example.dev", "x\u200b.y@example.dev"] };
    for (const n of ["o'brien", "O'Brien", "'o'brien'", "obrien", "mía.perez", "mia.perez", "Mía.Perez!", "x.y", "\u2060x.y"]) expect(spellsAddress(o, n)).toBe(true);
    for (const n of ["O Brien", "Mía Perez", "Mia  Perez"]) expect(spellsAddress(o, n)).toBe(false);
  });

  test("a shared login is read with the same comparison", async () => {
    const namer: any = { address: async () => null, name: async () => "Mia" };
    const sharer = { email: ME, alternate_emails: [ALT] };
    for (const login of [ME, ALT, "pool-mia.cole", "m.cole"]) expect(await loginFor(namer, login, sharer)).toBe("Mia");
    expect(await loginFor(namer, "Mia Cole", sharer)).toBe("Mia Cole");
    expect(await loginFor(namer, ME, {})).toBe(ME);
  });
});

describe("turning the setting on replaces a name that spells an address, and the answer carries the name now stored", () => {
  for (const name of [ME, ALT, "mia.cole", "Mia.Cole", " m.cole "]) {
    test(`${JSON.stringify(name)} becomes the GitHub username when it is clear, else the handle, else the neutral word`, async () => {
      for (const [extra, expected] of [[{ github_username: "miac", username: "mia-c" }, "miac"], [{ username: "mia-c" }, "mia-c"], [{ github_username: "mia.cole" }, NEUTRAL_TEAMMATE], [{}, NEUTRAL_TEAMMATE]] as const) {
        const p = await person({ name, ...extra });
        const answer = await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
        expect(answer).toEqual({ name: expected });
        expect((await p.read()).name).toBe(expected);
      }
    });
  }

  test("a name that is a name stays, and turning the setting off restores nothing", async () => {
    const p = await person({ name: "Mia Cole", github_username: "miac" });
    expect(await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true })).toEqual({ name: "Mia Cole" });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect((await p.read()).name).toBe("Mia Cole");
    const q = await person({ name: ME, github_username: "miac" });
    await q.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
    await q.me.mutation(api.users.updatePrivacySettings, { hide_email: false });
    expect((await q.read()).name).toBe("miac");
  });

  test("a person who shows their address keeps the name the account has, and a nameless one stays nameless", async () => {
    const p = await person({ name: ME });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_activity: true });
    expect((await p.read()).name).toBe(ME);
    expect(await p.t.run((ctx: any) => settleName(ctx, p.id))).toBe(ME);
    const n = await person();
    expect(await n.me.mutation(api.users.updatePrivacySettings, { hide_email: true })).toEqual({ name: null });
    expect((await n.read()).name).toBeUndefined();
  });

  test("the person can write another name right after", async () => {
    const p = await person({ name: ME });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
    await p.me.mutation(api.users.updateProfile, { name: "Mia" });
    expect((await p.read()).name).toBe("Mia");
  });
});

describe("while it is on, every later writer keeps the rule", () => {
  test("the profile save refuses an address, another of theirs and the part before the @, and says why", async () => {
    const p = await person({ hide_email: true, name: "Mia Cole" });
    for (const name of [ME, ALT, "mia.cole", "m.cole", "Someone@else.dev"]) {
      await expect(p.me.mutation(api.users.updateProfile, { name })).rejects.toThrow(/While your email is hidden, your name cannot be your address/);
      expect((await p.read()).name).toBe("Mia Cole");
    }
    await p.me.mutation(api.users.updateProfile, { name: "Mia", bio: "hi" });
    expect((await p.read()).name).toBe("Mia");
  });

  test("the profile save of a person who shows the address takes it, as before", async () => {
    const p = await person();
    await p.me.mutation(api.users.updateProfile, { name: ME });
    expect((await p.read()).name).toBe(ME);
  });

  test("a sign-in that fills an address in as the name settles it, and one that brings a name keeps it", async () => {
    const callbacks: any = codecastAuthConfig().callbacks;
    const p = await person({ hide_email: true, github_username: "miac" });
    await p.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: p.id, type: "oauth", provider: { id: "github" }, profile: { email: ME, name: ME, github_id: "7" } }));
    const row = await p.read();
    expect(row.github_id).toBe("7");
    expect(row.name).toBe("miac");
    const q = await person({ hide_email: true });
    await q.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: q.id, type: "oauth", provider: { id: "github" }, profile: { email: ME, name: "Mia Cole", github_id: "7" } }));
    expect((await q.read()).name).toBe("Mia Cole");
  });

  test("a sign-in that links a GitHub login the name spells settles it", async () => {
    const p = await person({ hide_email: true });
    await p.t.run((ctx: any) => ctx.db.patch(p.id, { name: "mia-cole", email: "mia-cole@example.dev" }));
    const callbacks: any = codecastAuthConfig().callbacks;
    await p.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: p.id, type: "oauth", provider: { id: "github" }, profile: { email: "mia-cole@example.dev", name: "mia-cole", github_id: "8", github_username: "mia-cole" } }));
    expect((await p.read()).name).toBe(NEUTRAL_TEAMMATE);
  });

  test("moving the account to an address its name spells settles it", async () => {
    const p = await person({ hide_email: true, name: "mia.new" });
    await p.t.run(async (ctx: any) => {
      await ctx.db.insert("authAccounts", { userId: p.id, provider: "password", providerAccountId: ME, secret: "hash" });
    });
    await p.me.mutation(api.accountEmail.requestEmailChange, { email: "mia.new@newco.dev" });
    await p.t.run(async (ctx: any) => {
      const row = await ctx.db.query("work_email_codes").withIndex("by_user", (q: any) => q.eq("user_id", p.id)).first();
      await ctx.db.patch(row._id, { code_hash: await sha256Hex("123456") });
    });
    expect(await p.me.mutation(api.accountEmail.confirmEmailChange, { email: "mia.new@newco.dev", code: "123456" })).toEqual({ changed: true, email: "mia.new@newco.dev" });
    expect((await p.read()).name).toBe(NEUTRAL_TEAMMATE);
  });

  test("adding another address its name spells settles it", async () => {
    const p = await person({ hide_email: true, name: "mia", username: "mia-c" });
    await p.me.mutation(api.users.addAlternateEmail, { email: "mia@elsewhere.dev" });
    expect((await p.read()).name).toBe("mia-c");
  });

  test("the handle claim refuses a handle that spells an address of theirs, and takes another", async () => {
    const p = await person({ hide_email: true, name: "Mia Cole", email: "mia-cole@example.dev", alternate_emails: [] });
    await expect(p.me.mutation(api.users.claimUsername, { username: "mia-cole" })).rejects.toThrow(/While your email is hidden, your handle/);
    expect((await p.read()).username).toBeUndefined();
    await p.me.mutation(api.users.claimUsername, { username: "miac" });
    expect((await p.read()).username).toBe("miac");
    const open = await person({ name: "Mia Cole", email: "mia-cole@example.dev", alternate_emails: [] });
    await open.me.mutation(api.users.claimUsername, { username: "mia-cole" });
    expect((await open.read()).username).toBe("mia-cole");
  });

  test("a name written for a person who shows the address is not settled", async () => {
    const p = await person({ name: ME });
    await p.me.mutation(api.users.addAlternateEmail, { email: "mia@elsewhere.dev" });
    expect((await p.read()).name).toBe(ME);
    expect(personNameFor(await p.read(), null)).toBe(ME); // as before: nothing is hidden
  });
});
