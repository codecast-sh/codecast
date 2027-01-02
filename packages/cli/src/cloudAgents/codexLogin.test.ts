// What the machine says its Codex sign-in is, for the Connect dialog: only "no
// credential at all" may read as signed out with no detail, since that is the
// one state the dialog signs in from with a single press. And a start: it ends
// the credential in use, so the machine looks at what it has right before.
// Run: cd packages/cli && bun test src/cloudAgents/codexLogin.test.ts
import { expect, test } from "bun:test";
import { CodexCloudAdapter } from "./codex.js";
import { checkCloudAgentLogin, CloudAgentRegistry } from "./registry.js";
import type { CloudAgentLoginCommand } from "./types.js";
import { withoutCodexKeys } from "../test-helpers/codexKeys.js";

withoutCodexKeys();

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

const LOGIN = JSON.stringify({ tokens: { refresh_token: "r" } });
const API_KEY = JSON.stringify({ OPENAI_API_KEY: "sk-test" });
for (const deviceCode of [false, true]) {
  const how = deviceCode ? "with a code" : "in its browser";
  test(`a start ${how} runs only over the credential the person was shown`, async () => {
    let auth: string | null = null;
    const ran: CloudAgentLoginCommand[] = [];
    const prompt = { url: "https://auth.example.com/device", code: "ABCD-1234" };
    const adapter = new CodexCloudAdapter({
      readAuth: () => auth,
      fetchImpl: (() => { throw new Error("no request is made"); }) as unknown as typeof fetch,
      runLogin: async (command) => { ran.push(command); return deviceCode ? prompt : undefined; },
    });
    const registry = new CloudAgentRegistry([adapter], {} as ConstructorParameters<typeof CloudAgentRegistry>[1], () => "/nonexistent/sessions.json");
    const start = async (now: string | null, replaces?: string) => { auth = now; ran.length = 0; const answer = await registry.startLogin("codex", { deviceCode, replaces }); return { ran: ran.length, answer }; };

    // Shown as signed out, and somebody signed in there since. A client that does not say what it showed counts as that too.
    for (const shown of ["none", undefined]) {
      expect(await start(LOGIN, shown)).toMatchObject({ ran: 0, answer: { state: "expired" } });
      expect(await start(API_KEY, shown)).toMatchObject({ ran: 0, answer: { state: "signed_out", detail: expect.stringContaining("API key") } });
    }
    // Reviewed as one credential, and it is another by now.
    expect(await start(LOGIN, "api_key")).toMatchObject({ ran: 0, answer: { state: "expired" } });
    expect(await start(null, "login")).toEqual({ ran: 0, answer: { state: "signed_out" } });
    // Still what the person saw.
    for (const [now, shown] of [[null, "none"], [null, undefined], [LOGIN, "login"], [API_KEY, "api_key"]] as const) {
      expect(await start(now, shown)).toEqual({ ran: 1, answer: { state: "started", ...(deviceCode ? { url: prompt.url, detail: prompt.code } : {}) } });
      expect(ran[0].deviceCode).toBe(deviceCode);
    }
  });
}
