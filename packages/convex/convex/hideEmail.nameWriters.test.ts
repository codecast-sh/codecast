// A name a person chose is never deleted or refused. Turning the setting on, saving the profile, adding another address
// or signing in again leave it alone. Whether it reads as an address is decided when it is read, so turning the setting
// off gives every name back. A name that is an address (it holds an @), or that spells a local part which is no ordinary
// name (it holds a digit, dot, underscore, plus or dash), reads as "Teammate" to anyone but the person. A plain name that
// equals a simple local part, `Mia` for `mia@example.dev`, is a name.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { codecastAuthConfig } from "./auth";
import { nameIsOwnAddress, personNameFor, plainNameOf, publicPersonName } from "./lib/personNaming";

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
  test("an address and a name that spells an odd local part read as the address, an ordinary name does not", () => {
    const p = { email: ME, alternate_emails: [ALT], hide_email: true };
    for (const n of [ME, ALT, "someone@else.dev", "@mia", "mia.cole", "Mia.Cole", " m.cole "]) expect(nameIsOwnAddress(p, n)).toBe(true);
    for (const n of ["Mia Cole", "Mia", undefined, ""]) expect(nameIsOwnAddress(p, n)).toBe(false);
    // a local part with a digit, an underscore, a plus or a dash is no ordinary name either, a plain one is
    for (const local of ["mia2", "mia_c", "mia-c", "mia+x"]) expect(nameIsOwnAddress({ email: `${local}@x.dev`, hide_email: true }, local)).toBe(true);
    expect(nameIsOwnAddress({ email: "mia@x.dev", hide_email: true }, "Mia")).toBe(false);
    expect(nameIsOwnAddress({ email: "mia@x.dev", alternate_emails: ["m@old.dev"], hide_email: true }, "m")).toBe(false);
    // the part before the @ is theirs to be called only while they hide the address, and only an odd one is an address
    expect(nameIsOwnAddress({ email: ME }, "mia.cole")).toBe(false);
  });

  test("a person always reads their own name, others read a name that is an address as none", () => {
    const mia = { _id: "u1", email: ME, name: "mia.cole", hide_email: true };
    expect(personNameFor(mia, { userId: "u1" })).toBe("mia.cole");
    expect(personNameFor(mia, null)).toBe("Teammate");
    expect(publicPersonName(mia)).toBeNull();
    expect(plainNameOf(mia, "Someone")).toBe("Someone");
    const plain = { _id: "u1", email: "mia@x.dev", name: "Mia", hide_email: true };
    expect(personNameFor(plain, null)).toBe("Mia");
    expect(publicPersonName(plain)).toBe("Mia");
    expect(plainNameOf(plain, "Someone")).toBe("Mia");
  });
});

describe("no write deletes or refuses a name", () => {
  for (const name of [ME, ALT, "mia.cole", "m.cole", "Mia", "Mia Cole"]) {
    test(`turning the setting on keeps the name ${name}, and turning it off gives it back`, async () => {
      const p = await person({ name });
      await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
      expect((await p.read()).name).toBe(name);
      await p.me.mutation(api.users.updatePrivacySettings, { hide_email: false });
      const off = await p.read();
      expect(off.name).toBe(name);
      expect(personNameFor(off, null)).toBe(name.includes("@") ? "Teammate" : name);
    });
  }

  test("a plain name equal to the local part survives the setting, a profile save with a bio and a second address", async () => {
    const p = await person({ name: "Mia", email: "mia@example.dev", alternate_emails: [] });
    await p.me.mutation(api.users.updatePrivacySettings, { hide_email: true });
    expect((await p.read()).name).toBe("Mia");
    await p.me.mutation(api.users.updateProfile, { name: "Mia", bio: "hello", title: "Eng" });
    const saved = await p.read();
    expect([saved.name, saved.bio, saved.title]).toEqual(["Mia", "hello", "Eng"]);
    await p.me.mutation(api.users.addAlternateEmail, { email: "mia@old-job.dev" });
    expect((await p.read()).name).toBe("Mia");
    expect(personNameFor(await p.read(), null)).toBe("Mia");
  });

  test("the profile save takes any name while the setting is on, an address included", async () => {
    const p = await person({ hide_email: true });
    for (const name of [ME, ALT, "mia.cole", "Mia Cole"]) {
      await p.me.mutation(api.users.updateProfile, { name, bio: "hi" });
      expect((await p.read()).name).toBe(name);
    }
  });

  test("a sign-in that fills the empty name with the address leaves it, and it reads as none to others", async () => {
    const p = await person({ hide_email: true });
    const callbacks: any = codecastAuthConfig().callbacks;
    await p.t.run((ctx: any) => callbacks.createOrUpdateUser(ctx, { existingUserId: p.id, type: "oauth", provider: { id: "github" }, profile: { email: ME, name: ME, github_id: "7" } }));
    const row = await p.read();
    expect(row.name).toBe(ME);
    expect(personNameFor(row, null)).toBe("Teammate");
  });

  test("adding another address its name spells leaves the name, and others read none of it", async () => {
    const p = await person({ hide_email: true, name: "mia.new", email: "mia.old@example.dev" });
    await p.me.mutation(api.users.addAlternateEmail, { email: "mia.new@elsewhere.dev" });
    const row = await p.read();
    expect(row.name).toBe("mia.new");
    expect(personNameFor(row, null)).toBe("Teammate");
    expect(personNameFor(row, { userId: p.id })).toBe("mia.new");
  });
});
