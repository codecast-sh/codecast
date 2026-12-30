// Opening an existing account from a sign-in that landed on a new, empty one
// (accountEmail.ts): an Apple ID on another address, Hide My Email, or an older
// account whose address was never proven. The mailed code is what opens it, and an account that holds
// anything is never moved.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { getFunctionName } from "convex/server";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules as modules } from "./testModules.testkit";
import { sha256Hex } from "./lib/hash";

const MINE = "sam@home.example";
const RELAY = "x1y2@privaterelay.appleid.com";

async function setup(appleEmail = RELAY) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const original = await ctx.db.insert("users", { email: MINE, name: "Sam" } as any);
    await ctx.db.insert("authAccounts", { userId: original, provider: "github", providerAccountId: "42" } as any);
    const team = await ctx.db.insert("teams", { name: "Home", created_at: 1, invite_code: "abc" } as any);
    await ctx.db.insert("team_memberships", { user_id: original, team_id: team, role: "member", joined_at: 1 } as any);
    const fresh = await ctx.db.insert("users", { email: appleEmail, name: "Sam", emailVerificationTime: 1 } as any);
    const apple = await ctx.db.insert("authAccounts", { userId: fresh, provider: "apple-native", providerAccountId: "apple-1", emailVerified: appleEmail } as any);
    return { original, team, fresh, apple };
  });
  return { t, ...ids, authed: t.withIdentity({ subject: ids.fresh }) };
}
type S = Awaited<ReturnType<typeof setup>>;

/** The test cannot read the mailed code, so it sets one it knows. */
const knownCode = (s: S, code = "ABCDE23456") => s.t.run(async (ctx) => {
  const row = await ctx.db.query("work_email_codes").withIndex("by_user", (q) => q.eq("user_id", s.fresh)).first();
  await ctx.db.patch(row!._id, { code_hash: await sha256Hex(code) });
});
const ownerOf = (s: S): Promise<Id<"users">> => s.t.run(async (ctx) => (await ctx.db.get(s.apple))!.userId as Id<"users">);

describe("connecting an existing account", () => {
  test.each([["a hidden address", RELAY], ["the same, never proven address", MINE], ["another address of the person's", "sam@other.example"]])("an Apple sign-in with %s moves to the account the code proves", async (_label, appleEmail) => {
    const s = await setup(appleEmail);
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
    expect(await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: " Sam@Home.example " })).toEqual({ sent_to: MINE });
    const mail = await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .find((job) => job.name === getFunctionName(internal.teamDiscovery.deliverWorkEmailCode)));
    expect(mail!.args[0]).toMatchObject({ email: MINE, connecting: true });
    expect(await ownerOf(s)).toBe(s.fresh);

    await knownCode(s);
    expect(await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).toEqual({ connected: true });
    expect(await ownerOf(s)).toBe(s.original);
    // The empty account is gone, so a later sign-in cannot land on it.
    expect(await s.t.run((ctx) => ctx.db.get(s.fresh))).toBeNull();
  });

  test("a wrong code moves nothing and costs a try", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    expect(await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ZZZZZ99999" })).toMatchObject({ connected: false });
    expect(await ownerOf(s)).toBe(s.fresh);
    const row = await s.t.run((ctx) => ctx.db.query("work_email_codes").withIndex("by_user", (q) => q.eq("user_id", s.fresh)).first());
    expect(row!.attempts).toBe(1);
  });

  test("a code for one address does not open the account at another", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: "me@else.example" });
    await knownCode(s);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("an account that came into use after the code went out is not moved", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await s.t.run((ctx) => ctx.db.insert("team_memberships", { user_id: s.fresh, team_id: s.team, role: "member", joined_at: 2 } as any));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("two accounts in use at one address are never guessed between", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      const other = await ctx.db.insert("users", { email: MINE } as any);
      await ctx.db.insert("team_memberships", { user_id: other, team_id: s.team, role: "member", joined_at: 2 } as any);
    });
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("the code is too long to guess, and an address is mailed only so many an hour, whoever asks", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    const jobs = await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()));
    expect((jobs[0].args[0] as any).code).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    let sent = 1;
    for (let i = 0; i < 4; i++) {
      const other = await s.t.run(async (ctx) => {
        const id = await ctx.db.insert("users", { email: `r${i}@privaterelay.appleid.com` } as any);
        await ctx.db.insert("authAccounts", { userId: id, provider: "github", providerAccountId: `g${i}` } as any);
        return id;
      });
      for (let n = 0; n < 5; n++) {
        await s.t.withIdentity({ subject: other }).mutation(api.accountEmail.requestAccountConnect, { email: MINE }).then(() => { sent++; }, () => {});
      }
    }
    expect(sent).toBe(10);
  });

  test("a code mailed to prove the account's own address opens nothing", async () => {
    const s = await setup(MINE);
    await s.t.run(async (ctx) => {
      await ctx.db.insert("work_email_codes", { user_id: s.fresh, email: MINE, code_hash: await sha256Hex("ABCDE23456"), expires_at: Date.now() + 60_000, attempts: 0 });
    });
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).rejects.toThrow();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("the account opened is proven from then on, and its owner is told", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "abcde-23456" });
    expect((await s.t.run((ctx) => ctx.db.get(s.original)))!.emailVerificationTime).toBeGreaterThan(0);
    const mail = await s.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .find((job) => job.name === getFunctionName(internal.emails.send.sendSignInAdded)));
    expect(mail!.args[0]).toMatchObject({ email: MINE, provider: "Apple" });
  });

  test("an account with a password opens only once its address is proven, and until then nothing changes", async () => {
    const s = await setup();
    await s.t.run((ctx) => ctx.db.insert("authAccounts", { userId: s.original, provider: "password", providerAccountId: MINE, secret: "hash" } as any));
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    const open = () => s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" });
    await expect(open()).rejects.toThrow("Reset the password");
    expect(await ownerOf(s)).toBe(s.fresh);
    expect((await s.t.run((ctx) => ctx.db.get(s.original)))!.emailVerificationTime).toBeUndefined();
    await s.t.run((ctx) => ctx.db.patch(s.original, { emailVerificationTime: 1 }));
    expect(await open()).toEqual({ connected: true });
    expect(await ownerOf(s)).toBe(s.original);
  });

  test("a pending request to join a team is something held, a setup token is not", async () => {
    const s = await setup();
    await s.t.run((ctx) => ctx.db.insert("api_tokens", { user_id: s.fresh, token_hash: "t", name: "setup", created_at: 1, last_used_at: 1 } as any));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
    await s.t.run((ctx) => ctx.db.insert("team_join_requests", { team_id: s.team, user_id: s.fresh, status: "pending", created_at: 1 }));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
  });

  test("a mismatched session has ended, while foreign and sessionless subjects are left alone", async () => {
    const s = await setup();
    const other = await s.t.run((ctx) => ctx.db.insert("authSessions", { userId: s.fresh, expirationTime: Date.now() + 1e9 }));
    const ended = (subject: string) => s.t.withIdentity({ subject }).query(api.accountEmail.signInEnded, {});
    expect(await ended(`${s.original}|${other}`)).toBe(true);
    expect(await ended(`${s.original}|foreign-session`)).toBe(false);
    expect(await ended(s.original)).toBe(false);
  });

  test("where the emptied account is still signed in, its sign-in is told it ended and can make nothing", async () => {
    const s = await setup();
    const { session, live } = await s.t.run(async (ctx) => ({
      session: await ctx.db.insert("authSessions", { userId: s.fresh, expirationTime: Date.now() + 1e9 }),
      live: await ctx.db.insert("authSessions", { userId: s.original, expirationTime: Date.now() + 1e9 }),
    }));
    await s.t.run((ctx) => ctx.db.insert("api_tokens", { user_id: s.fresh, token_hash: "t", name: "setup", created_at: 1, last_used_at: 1 } as any));
    const old = s.t.withIdentity({ subject: `${s.fresh}|${session}` });
    expect(await old.query(api.accountEmail.signInEnded, {})).toBe(false);
    await old.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    expect(await old.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).toEqual({ connected: true });

    expect(await old.query(api.accountEmail.signInEnded, {})).toBe(true);
    await expect(old.mutation(api.teams.createTeam, { name: "Lost" })).rejects.toThrow("Not authenticated");
    await expect(old.mutation(api.apiTokens.createSetupToken, {})).rejects.toThrow();
    expect(await old.mutation(api.buckets.webCreate, { name: "Lost" }).then(() => "made", () => "refused")).toBe("refused");
    const left = await s.t.run(async (ctx) => ({
      teams: (await ctx.db.query("teams").collect()).length,
      tokens: (await ctx.db.query("api_tokens").collect()).length,
      buckets: (await ctx.db.query("inbox_buckets").collect()).length,
      sessions: (await ctx.db.query("authSessions").collect()).map((row) => row._id),
    }));
    expect(left).toEqual({ teams: 1, tokens: 0, buckets: 0, sessions: [live] });

    // The original account still exists. Only its own live session can act.
    const gone = s.t.withIdentity({ subject: `${s.original}|${session}` });
    expect(await gone.query(api.accountEmail.signInEnded, {})).toBe(true);
    await expect(gone.mutation(api.teams.createTeam, { name: "Gone" })).rejects.toThrow("Not authenticated");
    const mine = s.t.withIdentity({ subject: `${s.original}|${live}` });
    expect(await mine.query(api.accountEmail.signInEnded, {})).toBe(false);
    expect(await mine.mutation(api.teams.createTeam, { name: "Kept" })).toBeTruthy();
  });

  test("a free wallet is not something held, money in one is", async () => {
    const s = await setup();
    const wallet = await s.t.run((ctx) => ctx.db.insert("wallets", { user_id: s.fresh, plan: "free", period_start: 1, period_end: 2, period_cap_usd: 1, period_cost_usd: 0, period_reserved_usd: 0, topup_usd: 0 } as any));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
    await s.t.run((ctx) => ctx.db.patch(wallet, { topup_usd: 5 }));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
  });

  test.each([
    ["a connected Google account", "google_installations", "scope_user_id"],
    ["a synced folder", "data_folders", "user_id"],
    ["an inbox label", "inbox_buckets", "user_id"],
  ] as const)("%s is something held", async (_label, table, field) => {
    const s = await setup();
    await s.t.run((ctx) => ctx.db.insert(table as any, { [field]: s.fresh } as any));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
  });

  test("what signing in and opening the app write on the account is not something held", async () => {
    const s = await setup();
    await s.authed.mutation(api.users.storePushToken, { push_token: "ExponentPushToken[1]" });
    await s.authed.mutation(api.users.storeVoipPushToken, { voip_push_token: "v" });
    await s.authed.mutation(api.users.adoptTimezone, { timezone: "Europe/Paris" });
    await s.authed.mutation(api.users.updateProfile, { name: "Sam", bio: "", title: "", status: "available" });
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
  });

  test.each([
    ["a claimed handle", (s: S) => s.authed.mutation(api.users.claimUsername, { username: "sam-home" })],
    ["a bio", (s: S) => s.authed.mutation(api.users.updateProfile, { bio: "Builds boats" })],
    ["another address", (s: S) => s.authed.mutation(api.users.addAlternateEmail, { email: "sam@work.example" })],
    ["a linked GitHub", (s: S) => s.t.run((ctx) => ctx.db.patch(s.fresh, { github_id: "42", github_username: "sam" }))],
  ] as Array<[string, (s: S) => Promise<unknown>]>)("%s made after the code went out keeps the account", async (_label, make) => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    await make(s);
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
    await expect(s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).rejects.toThrow("in use");
    await expect(s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE })).rejects.toThrow("in use");
    expect(await s.t.run((ctx) => ctx.db.get(s.fresh))).not.toBeNull();
    expect(await ownerOf(s)).toBe(s.fresh);
  });

  test("a GitHub sign-in fills the GitHub fields itself, a wider GitHub grant is a connection", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      await ctx.db.patch(s.apple, { provider: "github", providerAccountId: "77" });
      await ctx.db.patch(s.fresh, { github_id: "77", github_username: "sam", github_avatar_url: "a", github_access_token: "x", github_scopes: ["read:user", "user:email"] });
    });
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(true);
    await s.t.run((ctx) => ctx.db.patch(s.fresh, { github_scopes: ["read:user", "user:email", "repo", "read:org"] }));
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
  });

  const addLogin = (s: S, provider: string, providerAccountId: string) => s.t.run((ctx) => ctx.db.insert("authAccounts", { userId: s.fresh, provider, providerAccountId } as any));

  test("an account with two sign-ins is asked for no code", async () => {
    const s = await setup();
    await addLogin(s, "google", "g-1");
    expect(await s.authed.query(api.accountEmail.canConnectAccount, {})).toBe(false);
    await expect(s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE })).rejects.toThrow("more than one way");
  });

  test("a sign-in added after the code went out gets no access, and neither does one that took its place", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    const google = await addLogin(s, "google", "g-1");
    const open = () => s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" });
    await expect(open()).rejects.toThrow("more than one way");
    expect(await ownerOf(s)).toBe(s.fresh);
    await s.t.run((ctx) => ctx.db.delete(s.apple));
    await expect(open()).rejects.toThrow("expired");
    expect((await s.t.run((ctx) => ctx.db.get(google)))!.userId).toBe(s.fresh);
  });

  test("one Apple ID used on the phone and the web is one sign-in, and both rows move", async () => {
    const s = await setup();
    await s.authed.mutation(api.accountEmail.requestAccountConnect, { email: MINE });
    await knownCode(s);
    const web = await addLogin(s, "apple", "apple-1");
    expect(await s.authed.mutation(api.accountEmail.confirmAccountConnect, { email: MINE, code: "ABCDE23456" })).toEqual({ connected: true });
    expect(await ownerOf(s)).toBe(s.original);
    expect((await s.t.run((ctx) => ctx.db.get(web)))!.userId).toBe(s.original);
  });
});
