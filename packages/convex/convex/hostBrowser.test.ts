// Whether agents may use a cloud machine's own Chrome: only a person signed in
// to the app sets it, the machine reads it as off unless a yes is stored, and
// each opening leaves one line without an address.
import { expect, setDefaultTimeout, setSystemTime, test, afterEach } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);
afterEach(() => { setSystemTime(); });

const SECRET = "host-browser-secret";
const DAY = 24 * 60 * 60 * 1000;

async function setup() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Crew", created_at: 1, invite_code: "x" } as any);
    const person = (name: string, extra = {}) => ctx.db.insert("users", { name, email: `${name}@example.test`, ...extra } as any);
    const owner = await person("ada");
    const other = await person("bo");
    const bot = await person("robo", { is_bot: true, team_id: team });
    await ctx.db.insert("team_memberships", { user_id: owner, team_id: team, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: other, team_id: team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(SECRET), name: "box", created_at: 1, last_used_at: 1, device_id: "box" } as any);
    for (const [user_id, device_id] of [[owner, "box"], [bot, "bot-box"]] as const) {
      await ctx.db.insert("devices", { user_id, device_id, label: device_id, platform: "linux", is_remote: true, last_seen: Date.now() } as any);
    }
    return { owner, other, bot };
  });
  const signIn = async (user: Id<"users">, made_by?: { kind: "dev_server" | "as_user"; machine: string }) => {
    const session = await t.run((ctx) => ctx.db.insert("authSessions", { userId: user, expirationTime: Date.now() + DAY, ...(made_by ? { made_by } : {}) }));
    return t.withIdentity({ subject: `${user}|${session}` });
  };
  const set = (who: { mutation: typeof t.mutation }, ...args: unknown[]) => who.mutation(api.dispatch.dispatch, { action: "setHostBrowser", args });
  const token = presentToken(SECRET, "box");
  const position = (device_id = "box") => t.query(api.hostBrowser.position, { api_token: token, device_id });
  const lines = () => t.run((ctx) => ctx.db.query("host_browser_openings").collect());
  return { t, ...ids, signIn, set, token, position, lines };
}

test("off until a person says otherwise, and each position reads back on the machine and the page", async () => {
  const { owner, signIn, set, position } = await setup();
  const ada = await signIn(owner);
  expect(await position()).toBe("off");
  for (const p of ["own_pages", "every_page", "off"] as const) {
    await set(ada, "box", p);
    expect(await position()).toBe(p);
    const row = (await ada.query(api.devices.listDevices, {})).find((d: any) => d.device_id === "box");
    expect(row!.host_browser).toBe(p === "off" ? undefined : p);
  }
  await expect(set(ada, "box", "sometimes")).rejects.toThrow("Unknown position");
  await expect(set(ada, "nope", "own_pages")).rejects.toThrow("Unknown device");
});

test("a session a tool made for itself, one that has ended, and an api token set nothing, not even off", async () => {
  const { t, owner, signIn, set, token, position } = await setup();
  await set(await signIn(owner), "box", "own_pages");
  for (const kind of ["dev_server", "as_user"] as const) {
    const tool = await signIn(owner, { kind, machine: "box-1" });
    for (const p of ["every_page", "off"]) await expect(set(tool, "box", p)).rejects.toThrow("Only a person signed in");
  }
  const ended = await signIn(owner);
  await t.run(async (ctx) => { for (const s of await ctx.db.query("authSessions").collect()) await ctx.db.delete(s._id); });
  await expect(set(ended, "box", "every_page")).rejects.toThrow("Only a person signed in");
  // A token is no sign-in here: the dispatch refuses it, and nothing in this module that takes a token writes the setting.
  await expect(set(t, "box", "every_page")).rejects.toThrow("Not authenticated");
  await t.mutation(api.hostBrowser.recordOpening, { api_token: token, device_id: "box" });
  expect(await position()).toBe("own_pages");
});

test("only the owner sets a machine, and an agent box is set by an admin of its team", async () => {
  const { t, owner, other, bot, signIn, set, position } = await setup();
  const ada = await signIn(owner);
  const bo = await signIn(other);
  await expect(set(bo, "box", "every_page")).rejects.toThrow("Unknown device");
  await expect(set(bo, "box", "every_page", owner)).rejects.toThrow("Only an admin");
  await expect(set(bo, "bot-box", "every_page", bot)).rejects.toThrow("Only an admin");
  expect(await position()).toBe("off");
  await set(ada, "bot-box", "own_pages", bot);
  const box = await t.run((ctx) => ctx.db.query("devices").filter((q) => q.eq(q.field("device_id"), "bot-box")).first());
  expect(box!.host_browser).toBe("own_pages");
});

test("a machine the caller does not own, or an unknown caller, reads as off", async () => {
  const { t, position } = await setup();
  expect(await position("bot-box")).toBe("off");
  expect(await t.query(api.hostBrowser.position, { api_token: "nobody", device_id: "box" })).toBe("off");
  expect(await t.query(api.hostBrowser.position, { device_id: "box" })).toBe("off");
});

test("an opening leaves machine, time and position; off leaves nothing; lines older than 90 days go", async () => {
  const { t, owner, signIn, set, token, lines } = await setup();
  const ada = await signIn(owner);
  const open = () => t.mutation(api.hostBrowser.recordOpening, { api_token: token, device_id: "box" });
  expect(await open()).toBe("off");
  expect(await lines()).toEqual([]);

  await set(ada, "box", "own_pages");
  const start = Date.now();
  setSystemTime(start);
  expect(await open()).toBe("own_pages");
  const [line] = await lines();
  const { _id, _creationTime, ...fields } = line;
  expect(fields).toEqual({ user_id: owner, device_id: "box", at: start, position: "own_pages" });

  setSystemTime(start + 91 * DAY);
  await open();
  expect((await lines()).map((l) => l.at)).toEqual([start + 91 * DAY]);
});

test("a machine that was removed and lists itself again is off", async () => {
  const { t, owner, signIn, set, token, position } = await setup();
  const ada = await signIn(owner);
  await set(ada, "box", "every_page");
  await t.run(async (ctx) => {
    const row = await ctx.db.query("devices").filter((q) => q.eq(q.field("device_id"), "box")).first();
    await ctx.db.patch(row!._id, { last_seen: Date.now() - DAY });
  });
  await ada.mutation(api.dispatch.dispatch, { action: "removeMachines", args: [["box"]] });
  await t.mutation(api.users.daemonHeartbeat, { api_token: token, version: "1.0.0", platform: "linux", pid: 1, device_id: "box" });
  expect(await position()).toBe("off");
});
