// While a person hides their address their stored display name never holds it: not the address, not another of theirs,
// not the part before the @. Every writer of `users.name`, and every write that can make the name one, keeps that, so
// the 38 queries that return the raw name need no help. Turning the setting off needs no repair.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { sha256Hex } from "./lib/hash";
import { codecastAuthConfig } from "./auth";
import { clearAddressName, nameIsOwnAddress } from "./lib/personNaming";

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
  test("the address, another of theirs and the part before the @ are the address, a name is not", () => {
    const p = { email: ME, alternate_emails: [ALT], hide_email: true };
    for (const n of [ME, ALT, "someone@else.dev", "mia.cole", "Mia.Cole", " m.cole "]) expect(nameIsOwnAddress(p, n)).toBe(true);
    for (const n of ["Mia Cole", "Mia", undefined, ""]) expect(nameIsOwnAddress(p, n)).toBe(false);
    // The part before the @ is theirs to be called only while they show the address.
    expect(nameIsOwnAddress({ email: ME }, "mia.cole")).toBe(false);
  });
});

describe("turning the setting on", () => {
  for (const name of [ME, ALT, "mia.cole", "m.cole"]) {
    test(`clears the name ${name}`, async () => {
      const p = await person({ name });
      await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
      const row = await p.read();
      expect(row.hide_email).toBe(true);
      expect(row.name).toBeUndefined();
    });
  }
  test("keeps a name that is a name", async () => {
    const p = await person({ name: "Mia Cole" });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect((await p.read()).name).toBe("Mia Cole");
  });
  test("and off leaves a working account: the name is set again from the profile", async () => {
    const p = await person({ name: ME });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: false });
    const off = await p.read();
    expect(off.hide_email).toBeUndefined();
    expect(off.name).toBeUndefined();
    expect((await p.me.query(api.users.getCurrentUser, {}))?._id).toBe(p.id);
    await p.me.mutation(api.users.updateProfile, { name: ME });
    expect((await p.read()).name).toBe(ME);
  });
});

describe("while it is on, every writer refuses to put the address back", () => {
  test("the profile save refuses the address, another of theirs and the part before the @, and takes a name", async () => {
    const p = await person({ hide_email: true });
    for (const name of [ME, ALT, "mia.cole", "m.cole"]) {
      await expect(p.me.mutation(api.users.updateProfile, { name })).rejects.toThrow(/While your email is hidden/);
      expect((await p.read()).name).toBeUndefined();
    }
    await p.me.mutation(api.users.updateProfile, { name: "Mia Cole", bio: "hi" });
    expect((await p.read()).name).toBe("Mia Cole");
  });
  test("the profile save of a person who shows the address takes it, as before", async () => {
    const p = await person();
    await p.me.mutation(api.users.updateProfile, { name: ME });
    expect((await p.read()).name).toBe(ME);
  });
  test("a sign-in that fills the empty name with the address leaves none", async () => {
    const p = await person({ hide_email: true });
    const callbacks: any = codecastAuthConfig().callbacks;
    await p.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: p.id, type: "oauth", provider: { id: "github" }, profile: { email: ME, name: ME, github_id: "7" } }));
    const row = await p.read();
    expect(row.github_id).toBe("7");
    expect(row.name).toBeUndefined();
  });
  test("a sign-in that brings a name keeps it", async () => {
    const p = await person({ hide_email: true });
    const callbacks: any = codecastAuthConfig().callbacks;
    await p.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: p.id, type: "oauth", provider: { id: "github" }, profile: { email: ME, name: "Mia Cole", github_id: "7" } }));
    expect((await p.read()).name).toBe("Mia Cole");
  });
  test("moving the account to an address its name spells leaves none", async () => {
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
    expect((await p.read()).name).toBeUndefined();
  });
  test("adding another address its name spells leaves none", async () => {
    const p = await person({ hide_email: true, name: "mia" });
    await p.me.mutation(api.users.addAlternateEmail, { email: "mia@elsewhere.dev" });
    expect((await p.read()).name).toBeUndefined();
  });
  test("clearAddressName touches nobody who shows the address", async () => {
    const p = await person({ name: ME });
    expect(await p.t.run((ctx: any) => clearAddressName(ctx, p.id))).toBe(false);
    expect((await p.read()).name).toBe(ME);
  });
});
