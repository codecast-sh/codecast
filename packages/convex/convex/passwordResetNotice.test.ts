// The "your password was changed" mail goes out from the server when a reset
// completes. The browser used to ask for it after signing in, and that call
// could reach the server before the new sign-in did, so no mail was sent.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { exportPKCS8, generateKeyPair } from "jose";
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

/** An account whose owner has asked for a reset, and the code mailed to them. */
async function awaitingReset() {
  const t = convexTest(schema, allModules);
  await signIn(t, { flow: "signUp", password: "old-password-1" });
  mails = [];
  await signIn(t, { flow: "reset" });
  // The welcome mail lands here too; the reset mail is the one that carries a code.
  const code = mails.map((m) => String(m.text).match(/^\s*([0-9A-Z]{6})\s*$/m)?.[1]).find(Boolean)!;
  expect(code).toBeTruthy();
  return { t, code };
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
