// The browser sign-in's own functions, cut from the daemon's source and run with the real account stores on disk. Only tmux,
// the server and the account endpoint are stand-ins: a pane "signs in" when the test writes its store and its last words.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { invalidateAccountsCache, readActiveCredential, saveProfile } from "./ccAccounts.js";
import { codecastPath } from "./codecastDir.js";
import { MintFlowControl } from "./mintFlowControl.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { cutDaemon } from "./test-helpers/cutDaemon.js";

const cred = (token: string) => JSON.stringify({ claudeAiOauth: {
  accessToken: token, refreshToken: `rt-${token}`, expiresAt: Date.now() + 3_600_000, scopes: ["user:inference", "user:profile"], subscriptionType: "max",
} });

let home: string;
let dir: IsolatedCodecastDir;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "login-flow-"));
  dir = isolateCodecastDir("login-flow-dir-");
  for (const k of ["HOME", "PATH", "CC_ACCOUNTS_FORCE_FILE"]) saved[k] = process.env[k];
  Object.assign(process.env, { HOME: home, PATH: path.join(home, "none"), CC_ACCOUNTS_FORCE_FILE: "1" });
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), cred("at-a"));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "u-a", emailAddress: "a@example.com" } }));
  invalidateAccountsCache();
  saveProfile("a");
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  globalThis.fetch = realFetch;
  dir.restore();
  fs.rmSync(home, { recursive: true, force: true });
  invalidateAccountsCache();
});

/** `identity`: the account endpoint's answer, held until the test lets it go. */
async function daemon({ verdict = "supported", identity = async () => {} }: { verdict?: string; identity?: () => Promise<void> } = {}) {
  const panes: string[] = [];
  const reports: any[] = [];
  let open: { text: string } | null = null;
  const loginFlow = new MintFlowControl();
  globalThis.fetch = (async () => { await identity(); return new Response(JSON.stringify({ account: { uuid: "u-n", email: "new@example.com" } })); }) as unknown as typeof fetch;
  const cut = await cutDaemon([
    "startLoginFlow", "watchLoginFlow", "superviseLoginFlow", "reportLoginOutcome", "endLoginPane", "reportAddedAccount",
    "startCodexAddFlow", "watchCodexAddFlow", "loginUrlPath", "loginFlowMetaPath", "submitLoginCode",
  ], {
    CONFIG_DIR: codecastPath("."), LOGIN_FLOW_TMUX: "login", LOGIN_FLOW_TIMEOUT_MS: 5_000, LOGIN_FLOW_POLL_MS: 5, loginFlow,
    secureStorageSupport: null, launchClaudePath: async () => "claude", checkSecureStorageSupport: async () => verdict,
    log: () => {}, handleSignInUrl: () => false, writeBrowserHook: () => "/hook", whichBin: () => "/bin/codex",
    endResumeParks: () => {}, sendHeartbeat: async () => {}, pushCredentialToRemoteHosts: async () => {}, resnapshotIfActiveFresher: async () => {},
    startUtilityPane: async (_: string, command: string) => { panes.push(command); open = { text: "" }; },
    killTmuxSessionAndTree: async () => { open = null; },
    tmuxExec: async () => { if (!open) throw new Error("no pane"); return { stdout: open.text }; },
    submitApprovalCode: async () => { await signIn("at-n"); },
    syncServiceRef: { completeLoginFlow: async (outcome: any) => { reports.push(outcome); return 0; }, reportLoginFlowUrl: async () => {} },
  });
  const storeOf = (command: string) => /CLAUDE_SECURESTORAGE_CONFIG_DIR='([^']+)'/.exec(command)?.[1];
  const signIn = async (token: string) => {
    fs.writeFileSync(path.join(storeOf(panes.at(-1)!)!, ".credentials.json"), cred(token));
    open!.text = "Login successful.";
  };
  return {
    panes, reports, signIn, storeOf, loginFlow, paneOpen: () => open !== null,
    add: (started_at: number) => cut.startLoginFlow({ started_at }, { force: false, openBrowser: true, add: true }) as Promise<string>,
    addCodex: (started_at: number) => cut.startCodexAddFlow(started_at, true) as Promise<string>,
    submit: () => cut.submitLoginCode("abc#state") as Promise<string>,
    settled: async () => { for (let i = 0; loginFlow.active && i < 500; i++) await new Promise((r) => setTimeout(r, 5)); },
  };
}

describe("adding a Claude account", () => {
  test("signs in apart from the machine's login, saves it and names the attempt it ends", async () => {
    const d = await daemon();
    const before = readActiveCredential();
    expect(await d.add(1)).toBe("login_flow_started");
    expect(path.dirname(d.storeOf(d.panes[0])!)).toBe(path.join(dir.dir, "claude-new-login"));
    await d.signIn("at-n");
    await d.settled();
    expect(d.reports).toEqual([{ status: "confirmed", started_at: 1, email: "new@example.com", profile: "new", already: undefined }]);
    expect(readActiveCredential()).toBe(before);
    expect(d.paneOpen()).toBe(false);
  });

  test("opens nothing until Claude Code has proved it keeps the login apart", async () => {
    for (const verdict of ["unknown", "unsupported"]) {
      const d = await daemon({ verdict });
      await expect(d.add(1)).rejects.toThrow(verdict === "unknown" ? "try again in a minute" : "ignores per-account");
      expect(d.panes).toEqual([]);
      expect(d.loginFlow.active).toBe(false);
    }
  });

  test("a switch to Codex while the account is being saved waits, and keeps its own pane", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const d = await daemon({ identity: async () => { asked.resolve(); await answer.promise; } });
    await d.add(1);
    await d.signIn("at-n");
    await asked.promise;
    const codex = d.addCodex(2);
    answer.resolve();
    expect(await codex).toBe("login_flow_started");
    await new Promise((r) => setTimeout(r, 50));
    expect(d.paneOpen()).toBe(true);
    expect(d.loginFlow.active).toBe(true);
    // The account signed into is kept; its report names the attempt it was, never the one that replaced it.
    expect(d.reports).toEqual([{ status: "confirmed", started_at: 1, email: "new@example.com", profile: "new", already: undefined }]);
    d.loginFlow.cancel(3);
  });

  test("a superseded attempt says nothing and leaves the newer one's store alone", async () => {
    const d = await daemon();
    await d.add(1);
    await d.add(2);
    expect(await d.add(2)).toBe("login_flow_superseded");
    expect(d.storeOf(d.panes[1])).not.toBe(d.storeOf(d.panes[0]));
    await d.signIn("at-n");
    await d.settled();
    expect(d.reports.map((r) => [r.status, r.started_at])).toEqual([["confirmed", 2]]);
  });

  test("a daemon that restarted takes the waiting sign-in over, attempt and store included", async () => {
    const d = await daemon();
    await d.add(7);
    // The restart: this process knows of no sign-in, and its pane still waits.
    Object.assign(d.loginFlow, { active: false, startedAt: undefined, generation: 100 });
    await d.submit();
    await d.settled();
    expect(d.reports).toMatchObject([{ status: "confirmed", started_at: 7, profile: "new" }]);
  });
});
