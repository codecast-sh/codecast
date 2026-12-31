// The GitHub App's JWT signed by the key service: what GitHub receives, the
// check before the switch, and what still works while the service is away.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { APP_KEY, arnOf, fakeKms, SIGN_KEY, type FakeKms } from "./keyService.testkit";
import { generateAppJWT, getInstallationToken } from "./lib/githubAppToken";
import { forgetDataKeys } from "./lib/sealed";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const TOKEN = "gh" + "s_installation_token";
const local = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OLD = { GITHUB_APP_ID: process.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY };
let kms: FakeKms;
let github: { url: string; jwt: string }[];
let app: () => Response;
beforeEach(() => {
  github = [];
  app = () => Response.json({ id: 77 });
  kms = fakeKms(async (url, init) => {
    github.push({ url, jwt: new Headers(init?.headers).get("authorization")!.replace("Bearer ", "") });
    return url.endsWith("/app") ? app() : Response.json({ token: TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
  });
  Object.assign(process.env, { GITHUB_APP_ID: "77", GITHUB_APP_KMS_KEY_ARN: arnOf(APP_KEY) });
  delete process.env.GITHUB_APP_PRIVATE_KEY;
});
afterEach(() => {
  kms.restore();
  for (const [k, v] of Object.entries(OLD)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

const signedBy = (jwt: string, key: KeyObject) => {
  const [head, claims, signature] = jwt.split(".");
  return verify("sha256", Buffer.from(`${head}.${claims}`), key, Buffer.from(signature, "base64url"));
};
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
const ctxOf = (t: ReturnType<typeof start>): any => ({ runMutation: (r: any, a: any) => t.mutation(r, a), runQuery: (r: any, a: any) => t.query(r, a) });
const start = () => convexTest(schema, allModules);

test("switched on, the key service signs and the deployment's own key is not needed", async () => {
  process.env.GITHUB_APP_KEY_SOURCE = "kms";
  expect((await getInstallationToken(ctxOf(start()), { installation_id: 5 })).token).toBe(TOKEN);
  expect(github).toHaveLength(1);
  expect(signedBy(github[0].jwt, kms.appKey)).toBe(true);
  const { iat, exp, iss } = claimsOf(github[0].jwt);
  expect(iss).toBe("77");
  expect(exp - iat).toBeLessThanOrEqual(600); // the most GitHub takes
  expect(kms.calls.filter((c) => c.action === "Sign").map((c) => c.key)).toEqual([arnOf(APP_KEY)]);
});

test("switched off, the deployment's own key signs and the key service is not asked", async () => {
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(local.privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  expect(signedBy(await generateAppJWT(), local.publicKey)).toBe(true);
  expect(kms.calls).toEqual([]);
  process.env.GITHUB_APP_KEY_SOURCE = "KMS";
  await expect(generateAppJWT()).rejects.toThrow('GITHUB_APP_KEY_SOURCE is "KMS"');
});

test("the check before the switch asks GitHub whose key it is", async () => {
  const t = start();
  const check = () => t.action(internal.connectionKeyRotation.keyServiceCheck, {});
  expect(await check()).toEqual({ ok: true, checked: ["vault", "sign-in", "github-app"] });
  expect(signedBy(github[0].jwt, kms.appKey)).toBe(true);
  app = () => Response.json({ id: 78 });
  expect(await check()).toMatchObject({ ok: false, reason: expect.stringContaining("another App's") });
  app = () => Response.json({}, { status: 401 });
  expect(await check()).toMatchObject({ ok: false, reason: expect.stringContaining("401") });
  process.env.GITHUB_APP_KMS_KEY_ARN = arnOf(SIGN_KEY); // signs, with a key GitHub does not know
  await check();
  expect(signedBy(github.at(-1)!.jwt, kms.appKey)).toBe(false);
  delete process.env.GITHUB_APP_ID;
  expect(await check()).toMatchObject({ ok: false, reason: expect.stringContaining("GITHUB_APP_ID") });
});

test("with the whole key service away a cached token does not open either, with the App's key alone gone it does", async () => {
  process.env.GITHUB_APP_KEY_SOURCE = "kms";
  const ctx = ctxOf(start());
  await getInstallationToken(ctx, { installation_id: 5 });
  process.env.GITHUB_APP_KMS_KEY_ARN = arnOf(OTHER); // AWS refuses to sign with it
  expect((await getInstallationToken(ctx, { installation_id: 5 })).token).toBe(TOKEN);
  await expect(getInstallationToken(ctx, { installation_id: 6 })).rejects.toThrow("GitHub cannot be reached as the codecast App");
  kms.fail = () => new Response("{}", { status: 503 });
  forgetDataKeys(); // on a real backend they last for one action
  await expect(getInstallationToken(ctx, { installation_id: 5 })).rejects.toThrow("GitHub cannot be reached as the codecast App");
  kms.fail = undefined;
  expect((await getInstallationToken(ctx, { installation_id: 5 })).token).toBe(TOKEN);
});
const OTHER = "66666666-2222-3333-4444-555555555555";
