// What the machine says its Codex sign-in is, for the Connect dialog: only "no
// credential at all" may read as signed out with no detail, since that is the
// one state the dialog signs in from with a single press.
// Run: cd packages/cli && bun test src/cloudAgents/codexLogin.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { CodexCloudAdapter } from "./codex.js";
import { checkCloudAgentLogin } from "./registry.js";

const KEYS = ["CODEX_API_KEY", "OPENAI_API_KEY"] as const;
const had = KEYS.map((k) => process.env[k]);
beforeEach(() => { for (const k of KEYS) delete process.env[k]; });
afterEach(() => KEYS.forEach((k, i) => { if (had[i] === undefined) delete process.env[k]; else process.env[k] = had[i]; }));

const check = (auth: string | null) => checkCloudAgentLogin(new CodexCloudAdapter({ readAuth: () => auth, fetchImpl: (() => { throw new Error("no request is made"); }) as unknown as typeof fetch }));

test("no credential at all: signed out, with nothing more to say", async () => {
  expect(await check(null)).toEqual({ state: "signed_out" });
});

test("a login with no access token yet is still a login, never signed out", async () => {
  expect((await check(JSON.stringify({ tokens: { refresh_token: "r" } }))).state).toBe("expired");
});

test("an API key, in the file or the environment, is named", async () => {
  const inFile = await check(JSON.stringify({ OPENAI_API_KEY: "sk-test" }));
  process.env.CODEX_API_KEY = "sk-env";
  const inEnv = await check(null);
  for (const s of [inFile, inEnv]) expect([s.state, s.detail]).toEqual(["signed_out", expect.stringContaining("API key")]);
});
