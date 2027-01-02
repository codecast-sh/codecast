// Read new replies: its own switch beside Read aloud (`users.read_aloud_replies`),
// which rests on it. Read aloud's own value stays "on" for a client that knows
// nothing of the new switch, and the server's gate for the voice is unchanged.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { SETTINGS_SIDE_EFFECTS } from "./dispatchSettings";

async function setup(user: object = {}) {
  const t = convexTest(schema, allModules);
  const id = await t.run(async (ctx) => ctx.db.insert("users", { name: "Ann", email: "ann@x.dev", ...user } as any));
  const bob = await t.run(async (ctx) => ctx.db.insert("users", { name: "Bob", email: "bob@x.dev", read_aloud: "on", read_aloud_replies: "on" } as any));
  return { t, id, bob, as: t.withIdentity({ subject: `${id}|session` }) };
}
const row = (t: Awaited<ReturnType<typeof setup>>["t"], id: any) => t.run(async (ctx) => ctx.db.get(id));

describe("setReadAloudReplies", () => {
  test("writes the caller's own row, off clears it, and Read aloud's value is not touched", async () => {
    const { t, id, bob, as } = await setup({ read_aloud: "on" });
    await as.mutation(api.dictation.setReadAloudReplies, { enabled: true });
    expect(await row(t, id)).toMatchObject({ read_aloud: "on", read_aloud_replies: "on" });
    expect((await row(t, bob))!.read_aloud_replies).toBe("on");
    await as.mutation(api.dictation.setReadAloudReplies, { enabled: false });
    const after = await row(t, id);
    expect(after!.read_aloud).toBe("on");
    expect(after!.read_aloud_replies).toBeUndefined();
  });

  test("it rests on Read aloud: it cannot be turned on while that is off", async () => {
    const { t, id, as } = await setup();
    await expect(as.mutation(api.dictation.setReadAloudReplies, { enabled: true })).rejects.toThrow("Turn on Read aloud first");
    expect((await row(t, id))!.read_aloud_replies).toBeUndefined();
    // Off is always allowed.
    await as.mutation(api.dictation.setReadAloudReplies, { enabled: false });
  });

  test("turning Read aloud off turns it off too, and turning Read aloud on leaves it off", async () => {
    const { t, id, as } = await setup({ read_aloud: "on", read_aloud_replies: "on" });
    await as.mutation(api.dictation.setReadAloud, { enabled: false });
    const off = await row(t, id);
    expect([off!.read_aloud, off!.read_aloud_replies]).toEqual([undefined, undefined]);
    await as.mutation(api.dictation.setReadAloud, { enabled: true });
    const after = await row(t, id);
    expect(after!.read_aloud).toBe("on");
    expect(after!.read_aloud_replies).toBeUndefined();
  });

  test("refuses a signed-out caller", async () => {
    const { t } = await setup({ read_aloud: "on" });
    await expect(t.mutation(api.dictation.setReadAloudReplies, { enabled: true })).rejects.toThrow("Not authenticated");
  });

  test("the store's dispatch reaches it, and reads the value as a boolean", async () => {
    const { t, id } = await setup({ read_aloud: "on" });
    const ctx = { runMutation: async (fn: any, args: any) => t.withIdentity({ subject: `${id}|session` }).mutation(fn, args) };
    await SETTINGS_SIDE_EFFECTS.setReadAloudReplies!(ctx as any, id, [true]);
    expect((await row(t, id))!.read_aloud_replies).toBe("on");
    await SETTINGS_SIDE_EFFECTS.setReadAloudReplies!(ctx as any, id, [false]);
    expect((await row(t, id))!.read_aloud_replies).toBeUndefined();
  });
});
