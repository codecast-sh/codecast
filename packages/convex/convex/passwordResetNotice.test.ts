// The "your password was changed" mail goes out from the server when a reset
// completes. The browser used to ask for it after signing in, and that call
// could reach the server before the new sign-in did, so no mail was sent.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { exportPKCS8, generateKeyPair } from "jose";
import { readPasswordResetLink } from "@codecast/shared/contracts/passwordResetLink";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const api = anyApi as any;
const EMAIL = "ana@example.com";
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
let mails: any[] = [];

beforeAll(async () => {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const env = {
    JWT_PRIVATE_KEY: await exportPKCS8(privateKey),
    CONVEX_SITE_URL: "https://test.convex.site",
    SITE_URL: "https://codecast.sh",
    RESEND_API_KEY: "test-key",
  };
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  // Resend is the only thing these flows call over the network.
  globalThis.fetch = (async (_url: unknown, init: any) => {
    mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: "mail" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const signIn = (t: any, params: Record<string, string>) =>
  t.action(api.auth.signIn, { provider: "password", params: { email: EMAIL, ...params } });
const notices = (t: any) => t.run(async (ctx: any) =>
  (await ctx.db.system.query("_scheduled_functions").collect()).filter((s: any) => s.name.includes("sendPasswordChanged")));

/** Lets the jobs a call scheduled start, and waits for them. */
const settled = async (t: any) => {
  await new Promise((done) => setTimeout(done, 20));
  await t.finishInProgressScheduledFunctions();
};

/** An account whose owner has asked for a reset, and the code in the link mailed to them. */
async function awaitingReset() {
  const t = convexTest(schema, allModules);
  await signIn(t, { flow: "signUp", password: "old-password-1" });
  mails = [];
  await signIn(t, { flow: "reset" });
  await settled(t);
  // The welcome mail lands here too; the reset mail is the one that carries a reset link.
  const url = mails.map((m) => String(m.text).match(/https:\/\/codecast\.sh\/reset-password#\S+/)?.[0]).find(Boolean)!;
  expect(url).toBeTruthy();
  const link = readPasswordResetLink(new URL(url).hash)!;
  expect(link.email).toBe(EMAIL);
  return { t, code: link.code };
}

test("a completed reset schedules one notice to the account's address, with nothing asked of the client", async () => {
  const { t, code } = await awaitingReset();
  expect(await notices(t)).toHaveLength(0);
  const done = await signIn(t, { flow: "reset-verification", code, newPassword: "new-password-2" });
  expect(done.tokens).toBeTruthy();
  const sent = await notices(t);
  expect(sent).toHaveLength(1);
  expect(sent[0].args[0].email).toBe(EMAIL);
  // A tab opened before the deploy still reports the reset itself, signed in or not.
  await t.mutation(api.emails.send.notifyPasswordChanged, {});
  expect(await notices(t)).toHaveLength(1);
  // The new password works, and an ordinary sign-in sends no notice.
  expect((await signIn(t, { flow: "signIn", password: "new-password-2" })).tokens).toBeTruthy();
  expect(await notices(t)).toHaveLength(1);
});

test("a wrong code changes nothing and sends no notice", async () => {
  const { t } = await awaitingReset();
  await signIn(t, { flow: "reset-verification", code: "WRONG0", newPassword: "new-password-2" }).catch(() => null);
  expect(await notices(t)).toHaveLength(0);
  expect((await signIn(t, { flow: "signIn", password: "old-password-1" })).tokens).toBeTruthy();
});

/** Too many failed tries on this address, counted so that no wait lifts it. */
const blockSignIn = (t: any, email: string) => t.run(async (ctx: any) => {
  const account = (await ctx.db.query("authAccounts").collect()).find((a: any) => a.providerAccountId === email);
  await ctx.db.insert("authRateLimits", { identifier: account._id, attemptsLeft: -1, lastAttemptTime: Date.now() + 86_400_000 });
});

test("a completed reset lets the person sign in again after too many failed tries, and nobody else", async () => {
  const { t, code } = await awaitingReset();
  const other = { email: "ben@example.com", password: "old-password-1" };
  await signIn(t, { ...other, flow: "signUp" });
  await blockSignIn(t, EMAIL);
  await blockSignIn(t, other.email);
  await signIn(t, { flow: "reset-verification", code, newPassword: "new-password-2" });
  expect((await signIn(t, { flow: "signIn", password: "new-password-2" })).tokens).toBeTruthy();
  await expect(signIn(t, { ...other, flow: "signIn" })).rejects.toThrow("Invalid credentials");
});

test("asking for a reset, or sending a wrong code, leaves the failed tries counted", async () => {
  const { t } = await awaitingReset();
  await blockSignIn(t, EMAIL);
  await signIn(t, { flow: "reset" });
  await settled(t);
  await signIn(t, { flow: "reset-verification", code: "WRONG0", newPassword: "new-password-2" }).catch(() => null);
  await expect(signIn(t, { flow: "signIn", password: "old-password-1" })).rejects.toThrow("Invalid credentials");
});

test("sign-in answers alike for an address with an account and one without", async () => {
  const t = convexTest(schema, allModules);
  await signIn(t, { flow: "signUp", password: "old-password-1" });
  const said = (params: Record<string, string>) => signIn(t, { flow: "signIn", password: "not-the-password", ...params }).then((r: any) => r, (e: any) => ({ data: e.data, message: e.message }));
  const wrong = await said({});
  expect(wrong.data).toBe("Invalid credentials");
  expect(await said({ email: "nobody@example.com" })).toEqual(wrong);
  // A blocked account is refused in the same words.
  const ben = { email: "ben@example.com", password: "old-password-1" };
  await signIn(t, { ...ben, flow: "signUp" });
  await blockSignIn(t, ben.email);
  expect(await said(ben)).toEqual(wrong);
});

test("asking for a reset answers alike for any address, before mail is sent, whatever becomes of it", async () => {
  const t = convexTest(schema, allModules);
  await signIn(t, { flow: "signUp", password: "old-password-1" });
  await settled(t);
  const sending = globalThis.fetch;
  const jobs = async () => (await t.run(async (ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((s: any) => s.name.includes("startReset")).map((s: any) => s.state.kind);
  try {
    mails = [];
    expect(await signIn(t, { flow: "reset", email: "nobody@example.com" })).toEqual({ tokens: null });
    await settled(t);
    expect(mails).toEqual([]);
    // The mail service holds the mail: the answer does not wait for it.
    let go = () => {};
    const held = new Promise<void>((done) => { go = done; });
    globalThis.fetch = (async (...args: [any, any]) => { await held; return sending(...args); }) as any;
    expect(await signIn(t, { flow: "reset" })).toEqual({ tokens: null });
    expect(mails).toEqual([]);
    go();
    await settled(t);
    expect(mails.map((m) => m.to).flat()).toEqual([EMAIL]);
    // It refuses the mail: the same answer, and the job is what failed.
    globalThis.fetch = (async () => new Response("no", { status: 500 })) as any;
    expect(await signIn(t, { flow: "reset" })).toEqual({ tokens: null });
    await settled(t);
    expect(await jobs()).toEqual(["success", "success", "failed"]);
  } finally {
    globalThis.fetch = sending;
  }
});
