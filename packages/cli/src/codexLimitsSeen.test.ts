/**
 * What a cloud host knows of its Codex limits. It never probes, so `cast usage` there had no Codex reading at all, and a
 * review went on being started on an account that had just refused one (ct-121951). Invented accounts throughout.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { codexRefusalReset, heardCodexLimits, recordCodexLimits } from "./codexAccounts";
import { CodexAppServer } from "./codexAppServer";
import { codexAuthIdentity } from "./codexAuthDecode";
import { buildCodexUsageRows, loadLocalCodexUsageProfiles } from "./codexUsageRows";
import { AGENT_AUTH_RECEIVER } from "./remote/agentAuthReceiver.py";
import { parseAgentAuthReceiverOutput } from "./remote/session-move";

const NOW = new Date(2026, 11, 30, 16, 2, 0).getTime();
const RESET = new Date(2027, 0, 6, 1, 50, 48).getTime();
const HOUR = 60 * 60 * 1000;
const refusal = (when: string) => ({ message: `You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${when}.`, codexErrorInfo: "usageLimitExceeded" });
const WEEK_REFUSED = refusal("Jan 6th, 2027 1:50 AM");
const report = (usedPercent: number, resetsAt = RESET, windowDurationMins = 10080) => ({ limitId: "codex", planType: "pro", primary: { usedPercent, windowDurationMins, resetsAt: Math.floor(resetsAt / 1000) }, secondary: null });

let root: string;
const saved: Record<string, string | undefined> = {};
const ENV = ["HOME", "CODECAST_CONFIG_DIR", "CODECAST_DIR", "CODECAST_CODEX_HOME", "CODEX_HOME"];

function authJson(accountId: string, email: string | undefined, refreshed = "2026-12-30T10:00:00Z"): string {
  const jwt = (o: unknown) => `h.${Buffer.from(JSON.stringify(o)).toString("base64url")}.s`;
  return JSON.stringify({ auth_mode: "chatgpt", last_refresh: refreshed, tokens: { account_id: accountId, access_token: `at ${refreshed}`, refresh_token: "rt", id_token: jwt({ email }) } });
}
const identity = () => codexAuthIdentity(path.join(root, ".codex"))!;
function signIn(accountId: string, email?: string): string {
  fs.writeFileSync(path.join(root, ".codex", "auth.json"), authJson(accountId, email));
  return identity();
}
/** The laptop's push as it reaches a cloud host: the real receiver, against this HOME. */
function push(bundle: { files?: object[]; absent?: string[] }) {
  const r = spawnSync("/bin/sh", ["-c", "umask 077; python3 -c \"$0\"", AGENT_AUTH_RECEIVER], {
    input: JSON.stringify({ origin: { user_id: "U", device_id: "D", pushed_at: "2026-12-30T12:00:00Z" }, files: [], absent: [], codexTrustPaths: [], ...bundle }),
    encoding: "utf-8", env: { ...process.env, HOME: root, CAST_MIRROR_LOCK_WAIT: "2" }, timeout: 15_000,
  });
  return parseAgentAuthReceiverOutput(r.stdout ?? "", r.status, r.stderr ?? "");
}
const pushLogin = (content: string) => push({ files: [{ path: "~/.codex/auth.json", content, mode: 0o600, last_refresh: Date.parse(JSON.parse(content).last_refresh) }] });
const row = (now = NOW) => buildCodexUsageRows(loadLocalCodexUsageProfiles(), now)[0];

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-limits-"));
  fs.mkdirSync(path.join(root, ".codex"));
  fs.mkdirSync(path.join(root, ".codecast"));
  fs.writeFileSync(path.join(root, ".codecast", "config.json"), JSON.stringify({ user_id: "U", auth_token: "t" }));
  process.env.HOME = root;
  process.env.CODECAST_CONFIG_DIR = path.join(root, ".codecast");
  process.env.CODECAST_DIR = path.join(root, ".codecast");
  process.env.CODECAST_CODEX_HOME = path.join(root, ".codex");
});
afterEach(() => {
  for (const k of ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("Codex limits seen while turns run", () => {
  it("a refused account reads as spent until its reset, then as unknown", () => {
    const login = signIn("acct-a", "a@example.com");
    expect(row()).toMatchObject({ reading: "unknown", has_room: null });

    recordCodexLimits(login, { rateLimits: report(77) }, NOW);
    expect(row()).toMatchObject({ reading: "known", has_room: true, worst: 77 });

    expect(recordCodexLimits(login, { refusal: WEEK_REFUSED }, NOW + HOUR)).toBe(true);
    expect(row(NOW + HOUR)).toMatchObject({ reading: "known", has_room: false, windows: [{ label: "Week (7d)", percent: 100, resets_at: Math.floor(RESET / 1000) * 1000 }] });
    expect(row(RESET - HOUR).has_room).toBe(false);
    expect(row(RESET + HOUR)).toMatchObject({ reading: "unknown", has_room: null });
  });

  it("a refusal with no report before it is saved with the time it names", () => {
    recordCodexLimits(signIn("acct-a", "a@example.com"), { refusal: WEEK_REFUSED }, NOW);
    expect(row()).toMatchObject({ has_room: false, windows: [{ label: "Week (7d)", resets_at: new Date(2027, 0, 6, 1, 51).getTime() }] });
  });

  it("the five-hour window is the one a refusal for later today fills", () => {
    const login = signIn("acct-a", "a@example.com");
    recordCodexLimits(login, { rateLimits: report(40) }, NOW);
    recordCodexLimits(login, { refusal: refusal("6:30 PM") }, NOW);
    expect(heardCodexLimits()).toMatchObject({ session: { percent: 100 }, weekly: { percent: 40 } });
  });

  it("a refusal that names no time ahead, and the empty report beside it, change nothing", () => {
    const login = signIn("acct-a", "a@example.com");
    recordCodexLimits(login, { rateLimits: report(77) }, NOW);
    const before = heardCodexLimits();
    for (const message of ["You’ve hit your usage limit.", refusal("Dec 29th, 2026 1:50 AM").message, refusal("Foo 6th, 2027 1:50 AM").message, undefined])
      expect(recordCodexLimits(login, { refusal: { message } }, NOW)).toBe(false);
    expect(recordCodexLimits(login, { rateLimits: { limitId: "codex", primary: null, secondary: null } }, NOW + HOUR)).toBe(false);
    expect(recordCodexLimits(login, { rateLimits: undefined }, NOW + HOUR)).toBe(false);
    expect(heardCodexLimits()).toEqual(before!);
  });

  it("a turn that was still running does not reopen a refused window, a new window does", () => {
    const login = signIn("acct-a", "a@example.com");
    recordCodexLimits(login, { refusal: WEEK_REFUSED }, NOW);
    recordCodexLimits(login, { rateLimits: report(99) }, NOW + 1000);
    expect(row().has_room).toBe(false);
    recordCodexLimits(login, { rateLimits: report(3, RESET + 48 * HOUR) }, NOW + HOUR);
    expect(row(NOW + HOUR)).toMatchObject({ has_room: true, worst: 3 });
  });

  it("each account keeps its own reading, also when the login changed after the turn began", () => {
    const old = signIn("acct-a", "a@example.com");
    const current = signIn("acct-b", "b@example.com");
    recordCodexLimits(old, { refusal: WEEK_REFUSED }, NOW);
    expect(row()).toMatchObject({ email: "b@example.com", reading: "unknown", has_room: null });
    recordCodexLimits(current, { rateLimits: report(14) }, NOW);
    expect(row()).toMatchObject({ email: "b@example.com", has_room: true, worst: 14 });
    signIn("acct-a", "a@example.com");
    expect(row()).toMatchObject({ email: "a@example.com", has_room: false });
  });

  it("a login that names no member saves nothing: an API key, or one whose email cannot be read", () => {
    for (const login of ["apikey", "signed-out", signIn("acct-a")]) expect(recordCodexLimits(login, { rateLimits: report(50) }, NOW)).toBe(false);
    expect(row()).toMatchObject({ reading: "unknown", has_room: null });
  });

  it("two members of one workspace never share a reading, with no saved profile to tell them apart", () => {
    expect(pushLogin(authJson("acct-w", "a@example.com")).files).toBe(1);
    const a = identity();
    expect(pushLogin(authJson("acct-w", "b@example.com", "2026-12-30T11:00:00Z")).files).toBe(1);
    recordCodexLimits(a, { refusal: WEEK_REFUSED }, NOW);
    expect(row()).toMatchObject({ email: "b@example.com", reading: "unknown", has_room: null });
    recordCodexLimits(identity(), { rateLimits: report(14) }, NOW);
    expect(row()).toMatchObject({ email: "b@example.com", has_room: true, worst: 14 });
  });

  it("a push of the same member's newer token keeps the reading, and a sign-out shows none", () => {
    pushLogin(authJson("acct-a", "a@example.com"));
    recordCodexLimits(identity(), { refusal: WEEK_REFUSED }, NOW);
    expect(pushLogin(authJson("acct-a", "a@example.com", "2026-12-30T15:00:00Z")).files).toBe(1);
    expect(fs.readFileSync(path.join(root, ".codex", "auth.json"), "utf-8")).toContain("at 2026-12-30T15:00:00Z");
    expect(row()).toMatchObject({ email: "a@example.com", has_room: false });
    expect(push({ absent: ["~/.codex/auth.json"] }).deleted).toBe(1);
    expect(heardCodexLimits()).toBeUndefined();
    expect(loadLocalCodexUsageProfiles()).toEqual([]);
    expect(fs.readFileSync(path.join(root, ".codecast", "codex-limits-heard.json"), "utf-8")).not.toContain("example.com");
  });

  it("an account whose windows have all reset is dropped when another is saved", () => {
    recordCodexLimits(signIn("acct-a", "a@example.com"), { refusal: WEEK_REFUSED }, NOW);
    recordCodexLimits(signIn("acct-b", "b@example.com"), { rateLimits: report(3, RESET + 100 * HOUR) }, RESET + HOUR);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(root, ".codecast", "codex-limits-heard.json"), "utf-8")).accounts)).toHaveLength(1);
  });

  it("reads noon and midnight as Codex writes them", () => {
    const at = (when: string) => new Date(codexRefusalReset(refusal(when).message, NOW)!).getHours();
    expect([at("Jan 6th, 2027 12:10 AM"), at("Jan 3rd, 2027 12:10 PM")]).toEqual([0, 12]);
  });
});

describe("the app server passes on what it hears", () => {
  const heard: unknown[][] = [];
  function server(onLimits = (...args: unknown[]) => void heard.push(args)) {
    heard.length = 0;
    const s = new CodexAppServer({ log: () => {}, onLimits }) as any;
    s.authIdentityAtSpawn = "chatgpt:acct-a:a@example.com";
    return { s, notify: (method: string, params: object) => s.handleNotification({ method, params }) };
  }
  const failed = (error: object) => ({ threadId: "t", turn: { id: "turn", status: "failed", error } });

  it("with the account it was started on, for a report and a refusal only", () => {
    const { notify } = server();
    notify("account/rateLimits/updated", { rateLimits: report(77) });
    notify("turn/completed", failed({ message: "model not found", codexErrorInfo: "badRequest" }));
    notify("turn/completed", failed(WEEK_REFUSED));
    expect(heard).toEqual([
      ["chatgpt:acct-a:a@example.com", { rateLimits: report(77) }],
      ["chatgpt:acct-a:a@example.com", { refusal: WEEK_REFUSED }],
    ]);
  });

  it("a reading that cannot be saved does not cost the turn", () => {
    const { s, notify } = server(() => { throw new Error("disk full"); });
    let completed = 0;
    s.on("turnCompleted", () => completed++);
    notify("turn/completed", failed(WEEK_REFUSED));
    expect(completed).toBe(1);
  });
});
