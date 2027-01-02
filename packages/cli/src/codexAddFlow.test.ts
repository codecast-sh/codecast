import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { waitForCodexLogin } from "./codexAddFlow.js";

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const LOGIN = JSON.stringify({
  tokens: {
    id_token: `${enc({ alg: "none" })}.${enc({ email: "new@example.org", exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`,
    access_token: "at-1", refresh_token: "rt-1", account_id: "acct-1",
  },
});

describe("waiting on a Codex sign-in to a further account", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-add-")); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
  const wait = (over: Partial<Parameters<typeof waitForCodexLogin>[0]>) => waitForCodexLogin({
    home, wantsPrompt: false, timeoutMs: 2_000, pollMs: 1, current: () => true,
    readPane: async () => "", paneGone: async () => false, onPrompt: () => {},
    add: () => ({ name: "new", email: "new@example.org" }), ...over,
  });

  test("hands the page and code over once, then saves the login that arrives", async () => {
    const prompts: unknown[] = [];
    let polls = 0;
    const outcome = await wait({
      wantsPrompt: true,
      onPrompt: (p) => prompts.push(p),
      readPane: async () => {
        if (++polls === 4) fs.writeFileSync(path.join(home, "auth.json"), LOGIN);
        return polls > 1 ? "Open https://auth.openai.com/codex/device\nand enter ACME-4181" : "";
      },
    });
    expect(prompts).toEqual([{ url: "https://auth.openai.com/codex/device", code: "ACME-4181" }]);
    expect(outcome).toEqual({ added: { name: "new", email: "new@example.org" } });
  });

  test("a closed window says why, in the CLI's own last words", async () => {
    let polls = 0;
    const readPane = async () => { if (++polls > 1) throw new Error("no pane"); return "Login cancelled."; };
    expect(await wait({ readPane, paneGone: async () => true })).toEqual({ reason: "Login cancelled." });
  });

  test("a login that cannot be saved, and one that never comes, are both refusals", async () => {
    expect(await wait({ timeoutMs: 10 })).toEqual({ reason: "timed out waiting for the browser sign-in" });
    fs.writeFileSync(path.join(home, "auth.json"), LOGIN);
    expect(await wait({ add: () => { throw new Error("no account in it"); } })).toEqual({ reason: "no account in it" });
  });

  test("a newer sign-in silences this one", async () => {
    fs.writeFileSync(path.join(home, "auth.json"), LOGIN);
    expect(await wait({ current: () => false })).toBeNull();
  });
});
