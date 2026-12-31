/** The renew-only receiver run for real, as ssh would, against a throwaway home. Every value here is made up. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseAgentAuthReceiverOutput } from "./agentAuthOutcome";
import { RENEW_RECEIVER } from "./renewOnly.py";

const d = spawnSync("python3", ["--version"]).status === 0 ? describe : describe.skip;
const OLD = new Date("2026-01-02T03:04:05Z");
let dir: string, home: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "renew-only-")));
  home = path.join(dir, "home");
  fs.mkdirSync(home);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const at = (rel: string) => path.join(home, rel);
const read = (rel: string) => fs.readFileSync(at(rel), "utf-8");
function put(rel: string, text: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), text, { mode });
}

/** Every file and folder: its kind, mode, time and content. */
function look(root = home): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    const what = st.isSymbolicLink() ? `-> ${fs.readlinkSync(p)}` : st.isDirectory() ? "dir" : fs.readFileSync(p, "latin1");
    out[path.relative(root, p) || "."] = `${(st.mode & 0o7777).toString(8)} ${st.mtimeMs} ${what}`;
    if (st.isDirectory()) for (const n of fs.readdirSync(p).sort()) walk(path.join(p, n));
  };
  walk(root);
  return out;
}
/** All of it last written long ago, so a rewrite shows. */
function age(root = home): void {
  for (const rel of Object.keys(look(root)).reverse()) if (!fs.lstatSync(path.join(root, rel)).isSymbolicLink()) fs.utimesSync(path.join(root, rel), OLD, OLD);
}

function push(kind: string, body: unknown) {
  return raw(JSON.stringify({ kind, body, from: "D" }));
}
function raw(input: string) {
  const r = spawnSync("/bin/sh", ["-c", "umask 077; python3 -B -c \"$0\"", RENEW_RECEIVER], { input, encoding: "utf-8", env: { ...process.env, HOME: home, CAST_MIRROR_LOCK_WAIT: "1" }, timeout: 30_000 });
  expect(r.stderr).toBe("");
  return { status: r.status, stdout: r.stdout, ...parseAgentAuthReceiverOutput(r.stdout, r.status, r.stderr) };
}
/** The machine's own note of what was renewed, which every renewal writes. */
const NOTES = ".codecast/login-renewals.jsonl";
const notes = () => read(NOTES).trim().split("\n").map((l) => JSON.parse(l));
/** Which paths a push changed, added or removed. Folders holding a replaced file, and ~/.codecast for its lock, get a new time. */
function changes(run: () => void): string[] {
  age();
  const before = look();
  run();
  const after = look();
  delete before[NOTES];
  delete after[NOTES];
  expect(Object.keys(after)).toEqual(Object.keys(before));
  return Object.keys(before).filter((k) => before[k] !== after[k] && !before[k].endsWith(" dir"));
}
function nothingWritten(run: () => void): void {
  age();
  const before = look();
  run();
  expect(look()).toEqual(before);
}

const file = (p: string, content: string, more: object = {}) => ({ path: p, content, mode: 0o600, ...more });
const bundle = (b: Record<string, unknown>) => ({ origin: { user_id: "U", device_id: "D", pushed_at: "2026-12-28T00:00:00Z" }, files: [] as Array<ReturnType<typeof file>>, absent: [], codexTrustPaths: [], ...b });
const codex = (last_refresh: string, token = "t") => JSON.stringify({ tokens: { access_token: token }, last_refresh });

const claude = (token: string, others = {}) => JSON.stringify({ claudeAiOauth: { accessToken: token }, ...others });
/** What else Claude Code keeps in the same file on the machine. */
const OTHERS = { mcpOAuth: { "notion|1": { accessToken: "the machine's own" } }, later: 1 };
/** A machine this device pushed everything to, with codex accounts, a login of its own and a foreign settings key beside it. */
function machine(): void {
  put(".codecast/config.json", '{"user_id":"U"}');
  put(".codecast/agent-auth-origin.json", JSON.stringify({ user_id: "U", device_id: "D", files: Object.fromEntries(["~/.codex/auth.json", "~/.gemini/oauth_creds.json", "~/.config/gcloud/credentials.db", "~/.aws/credentials", "~/.aws/config"].map((p) => [p, "D"])) }));
  put(".codecast/mirrored-claude-env.json", '["OPENAI_API_KEY", "GEMINI_API_KEY", "GONE_API_KEY"]\n');
  put(".codecast/provider-keys.json", '{\n  "openai": "old-1",\n  "groq": "stays"\n}\n');
  put(".codecast/codex-accounts/dev/auth.json", "snapshot");
  put(".codecast/codex-accounts.json", "{}");
  put(".codecast/codex-usage-accounts.json", "{}");
  put(".codecast/daemon.log", "a line\n", 0o644);
  put(".claude/.credentials.json", claude("old", OTHERS));
  put(".claude/settings.json", '{\n  "model": "x",\n  "env": {\n    "OWN": "own",\n    "OPENAI_API_KEY": "old-1",\n    "GEMINI_API_KEY": "g"\n  },\n  "hooks": {}\n}\n', 0o644);
  put(".codex/auth.json", codex("2026-12-01T00:00:00Z", "old"));
  put(".codex/config.toml", 'model = "m"\n');
  put(".gemini/oauth_creds.json", "gemini-old");
  put(".grok/auth.json", "the machine's own");
  put(".config/gcloud/credentials.db", "\u0001\u0002");
  put(".aws/credentials", "[default]\nk = old\n");
  put(".aws/config", "[default]\nregion = old\n");
}
/** What the laptop holds when all is in step with machine(). */
const inStep = () => bundle({
  files: [file("~/.codex/auth.json", read(".codex/auth.json"), { last_refresh: Date.parse("2026-12-01T00:00:00Z") }), file("~/.gemini/oauth_creds.json", "gemini-old"),
    file("~/.config/gcloud/credentials.db", Buffer.from("\u0001\u0002").toString("base64"), { encoding: "base64" }), file("~/.aws/credentials", read(".aws/credentials")), file("~/.aws/config", read(".aws/config"))],
  claudeEnv: { OPENAI_API_KEY: "old-1", GEMINI_API_KEY: "g" }, codexTrustPaths: ["/home/u/work/app"],
});

d("a sign-in push to a machine kept for its records", () => {
  test("an unchanged login is not rewritten", () => {
    machine();
    nothingWritten(() => {
      for (const r of [push("claude", claude("old")), push("keys", '{"groq":"stays","openai":"old-1"}'), push("agents", inStep())]) {
        expect(r).toMatchObject({ status: 0, pushed: true, files: 0, deleted: 0, env: [], kept: [] });
        expect(r.errors).toBeUndefined();
      }
    });
  });

  test("a records machine loses no file", () => {
    machine();
    nothingWritten(() => {
      const gone = push("agents", bundle({ absent: ["~/.codex/auth.json", "~/.gemini/oauth_creds.json", "~/.aws/credentials", "~/.aws/config"], claudeEnv: {}, codexTrustPaths: ["/home/u/work/app"] }));
      expect(gone).toMatchObject({ status: 0, files: 0, deleted: 0, env: [], trust: 0 });
      expect(push("keys", "{}")).toMatchObject({ status: 0, files: 0 });
    });
  });

  test("a changed login replaces that file alone: its mode stays, and the machine's log, stamp and manifest are not written", () => {
    machine();
    fs.chmodSync(at(".claude/.credentials.json"), 0o640);
    expect(changes(() => expect(push("claude", claude("new"))).toMatchObject({ files: 1 }))).toEqual([".claude/.credentials.json"]);
    expect(JSON.parse(read(".claude/.credentials.json"))).toEqual(JSON.parse(claude("new", OTHERS)));
    expect(fs.statSync(at(".claude/.credentials.json")).mode & 0o777).toBe(0o640);
    const b = inStep();
    b.files[1]!.content = "gemini-new";
    b.files[2]!.content = Buffer.from([0, 255, 7]).toString("base64");
    expect(changes(() => expect(push("agents", b)).toMatchObject({ files: 2, kept: [] }))).toEqual([".config/gcloud/credentials.db", ".gemini/oauth_creds.json"]);
    expect(fs.readFileSync(at(".config/gcloud/credentials.db")).equals(Buffer.from([0, 255, 7]))).toBe(true);
  });

  test("the Claude login is set inside the file: sign-ins made there stay, one pushed beside it is not taken, and a file without a login or that cannot be read is left", () => {
    machine();
    push("claude", claude("new", { mcpOAuth: { "notion|1": { accessToken: "pushed" }, "linear|2": { accessToken: "pushed" } } }));
    expect(JSON.parse(read(".claude/.credentials.json"))).toEqual(JSON.parse(claude("new", OTHERS)));
    put(".claude/.credentials.json", JSON.stringify(OTHERS));
    nothingWritten(() => expect(push("claude", claude("new")).kept).toEqual(["claude not-there"]));
    put(".claude/.credentials.json", "{ broken");
    nothingWritten(() => expect(push("claude", claude("new")).errors).toHaveLength(1));
    put(".claude/.credentials.json", claude("old"));
    nothingWritten(() => { for (const none of ["{}", '{"claudeAiOauth":{}}', '{"claudeAiOauth":"x"}', "[]"]) expect(push("claude", none).errors).toEqual(["~/.claude/.credentials.json:no Claude login"]); });
  });

  test("a renewed codex login leaves the codex accounts in place, and a newer one on the machine stays", () => {
    machine();
    const renewed = codex("2026-12-20T00:00:00Z", "new");
    expect(changes(() => expect(push("agents", bundle({ files: [file("~/.codex/auth.json", renewed, { last_refresh: Date.parse("2026-12-20T00:00:00Z") })] })).files).toBe(1))).toEqual([".codex/auth.json"]);
    expect(read(".codex/auth.json")).toBe(renewed);
    nothingWritten(() => expect(push("agents", bundle({ files: [file("~/.codex/auth.json", codex("2026-12-10T00:00:00Z"), { last_refresh: Date.parse("2026-12-10T00:00:00Z") })] })).kept).toEqual(["codex host-fresher"]));
  });

  test("what is not there is not created, not even a folder or the lock", () => {
    nothingWritten(() => {
      expect(push("claude", claude("new")).kept).toEqual(["claude not-there"]);
      expect(push("keys", '{"openai":"k"}').kept).toEqual(["keys not-there"]);
      expect(push("agents", bundle({ files: [file("~/.codex/auth.json", "x"), file("~/.aws/config", "x"), file("~/.aws/credentials", "x")], claudeEnv: { A_API_KEY: "a" }, codexTrustPaths: ["/x"] }))).toMatchObject({ files: 0, env: [], trust: 0 });
    });
    // Nor one this device pushed before and the machine has since lost: that is no failure either.
    machine();
    fs.rmSync(at(".gemini/oauth_creds.json"));
    nothingWritten(() => {
      const r = push("agents", inStep());
      expect(r).toMatchObject({ status: 0, pushed: true, files: 0, kept: [] });
      expect(r.errors).toBeUndefined();
    });
  });

  test("an Antigravity login is not started there: neither its token nor its two empty files", () => {
    put(".codecast/config.json", '{"user_id":"U"}');
    const dirs = ["~/.gemini/antigravity-cli/antigravity-oauth-token-unified", "~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session", "~/.gemini/antigravity-unified-session"];
    nothingWritten(() => expect(push("agents", bundle({ files: [file(dirs[0]!, '{"token":{"refresh_token":"r"}}', { grant: "g" }), file(dirs[1]!, ""), file(dirs[2]!, "")] }))).toMatchObject({ pushed: true, files: 0, kept: [] }));
  });

  test("a login this device never pushed stays, whoever else pushed it", () => {
    machine();
    nothingWritten(() => expect(push("agents", bundle({ files: [file("~/.grok/auth.json", "laptop's")] })).kept).toEqual(["~/.grok/auth.json host-owned"]));
    const other = bundle({ files: [file("~/.gemini/oauth_creds.json", "E's"), file("~/.aws/credentials", "E's")] });
    nothingWritten(() => expect(push("agents", { ...other, origin: { user_id: "U", device_id: "E" } }).kept).toEqual(["~/.gemini/oauth_creds.json host-owned", "~/.aws/credentials host-owned"]));
    nothingWritten(() => expect(push("agents", { ...inStep(), origin: { user_id: "V", device_id: "D" } })).toMatchObject({ status: 3, pushed: false }));
  });

  test("a link, a folder in a file's place or a linked folder is left alone, and what lies behind it", () => {
    machine();
    const away = path.join(dir, "away");
    fs.mkdirSync(away);
    fs.writeFileSync(path.join(away, "login"), "behind");
    fs.writeFileSync(path.join(away, "oauth_creds.json"), "behind");
    fs.rmSync(at(".claude/.credentials.json"));
    fs.symlinkSync(path.join(away, "login"), at(".claude/.credentials.json"));
    fs.rmSync(at(".gemini"), { recursive: true });
    fs.symlinkSync(away, at(".gemini"));
    fs.rmSync(at(".codex/auth.json"));
    fs.mkdirSync(at(".codex/auth.json"));
    const behind = look(away);
    nothingWritten(() => {
      expect(push("claude", claude("new")).errors).toEqual(["~/.claude/.credentials.json:unsafe destination file"]);
      expect(push("agents", bundle({ files: [file("~/.gemini/oauth_creds.json", "new"), file("~/.codex/auth.json", "new")] })).errors).toHaveLength(2);
    });
    expect(look(away)).toEqual(behind);
  });

  test("provider keys: the ones there get their new value, the others stay, none is added", () => {
    machine();
    expect(changes(() => expect(push("keys", '{"added":"no","groq":"","openai":"new-1"}')).toMatchObject({ files: 1, env: ["openai"] }))).toEqual([".codecast/provider-keys.json"]);
    expect(read(".codecast/provider-keys.json")).toBe('{\n  "openai": "new-1",\n  "groq": "stays"\n}\n');
    put(".codecast/provider-keys.json", "{ not json");
    nothingWritten(() => expect(push("keys", '{"openai":"new-2"}').errors).toHaveLength(1));
    nothingWritten(() => expect(push("keys", "not json").errors).toHaveLength(1));
  });

  test("settings.json: only a key the mirror put there and that is still there changes; a foreign key and the order stay", () => {
    machine();
    const env = { OPENAI_API_KEY: "new-1", GONE_API_KEY: "not back", ADDED_API_KEY: "no", OWN: "not mine" };
    expect(changes(() => expect(push("agents", bundle({ claudeEnv: env }))).toMatchObject({ env: ["OPENAI_API_KEY"], files: 1 }))).toEqual([".claude/settings.json"]);
    expect(read(".claude/settings.json")).toBe('{\n  "model": "x",\n  "env": {\n    "OWN": "own",\n    "OPENAI_API_KEY": "new-1",\n    "GEMINI_API_KEY": "g"\n  },\n  "hooks": {}\n}\n');
    expect(fs.statSync(at(".claude/settings.json")).mode & 0o777).toBe(0o644);
    put(".claude/settings.json", "{ broken");
    nothingWritten(() => expect(push("agents", bundle({ claudeEnv: { OPENAI_API_KEY: "new-2" } })).errors).toHaveLength(1));
  });

  test("the AWS pair is renewed while the profile setting is the same here and there, both files or neither", () => {
    machine();
    const pair = (n: string) => [file("~/.aws/credentials", `c ${n}`), file("~/.aws/config", `f ${n}`)];
    expect(changes(() => expect(push("agents", bundle({ files: pair("1") })).files).toBe(2))).toEqual([".aws/config", ".aws/credentials"]);
    put(".codecast/aws-profiles.json", '{"profiles":["wake"],"set_at":5}\n');
    expect(changes(() => expect(push("agents", bundle({ files: pair("2"), awsPin: { profiles: ["wake"], set_at: 9 } })).files).toBe(2))).toEqual([".aws/config", ".aws/credentials"]);
    fs.rmSync(at(".aws/config"));
    nothingWritten(() => expect(push("agents", bundle({ files: pair("3"), awsPin: { profiles: ["wake"], set_at: 9 } })).kept).toEqual(["~/.aws/config pair-incomplete"]));
  });

  test("with another profile setting here, the AWS files and the setting there stay, and one entry says so", () => {
    machine();
    const files = [file("~/.aws/credentials", "narrow"), file("~/.aws/config", "narrow")];
    nothingWritten(() => expect(push("agents", bundle({ files, awsPin: { profiles: ["wake"], set_at: 9 } })).kept).toEqual(["~/.aws other-profiles"]));
    put(".codecast/aws-profiles.json", '{"profiles":["wake"],"set_at":5}\n');
    nothingWritten(() => expect(push("agents", bundle({ files })).kept).toEqual(["~/.aws other-profiles"]));
    nothingWritten(() => expect(push("agents", bundle({ files, awsPin: { profiles: null, set_at: 9 } })).kept).toEqual(["~/.aws other-profiles"]));
  });

  test("each file replaced is noted with its time and the device that sent it, and no value; nothing replaced, nothing noted", () => {
    machine();
    nothingWritten(() => push("agents", inStep()));
    push("claude", claude("secret-1"));
    raw(JSON.stringify({ kind: "agents", from: "E", body: { ...bundle({ files: [file("~/.codex/auth.json", codex("2026-12-20T00:00:00Z", "secret-2"), { last_refresh: Date.parse("2026-12-20T00:00:00Z") })] }) } }));
    expect(notes()).toEqual([
      { at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/), login: "~/.claude/.credentials.json", from: "D" },
      { at: expect.any(String), login: "~/.codex/auth.json", from: "E" },
    ]);
    expect(read(NOTES)).not.toContain("secret");
    expect(fs.statSync(at(NOTES)).mode & 0o777).toBe(0o600);
  });

  test("a note that cannot be written says so, is not written through a link, and the login is renewed all the same", () => {
    machine();
    fs.writeFileSync(path.join(dir, "away"), "behind");
    fs.symlinkSync(path.join(dir, "away"), at(NOTES));
    const r = push("claude", claude("new"));
    expect(r).toMatchObject({ status: 0, files: 1 });
    expect(r.errors).toHaveLength(1);
    expect(r.errors![0]).toStartWith("login-renewals:");
    expect(fs.readFileSync(path.join(dir, "away"), "utf-8")).toBe("behind");
  });

  test("a failed second file puts the first of the pair back", () => {
    machine();
    // os.replace onto a folder fails after the first rename; the folder appears between the check and the rename.
    const script = RENEW_RECEIVER.replace("os.replace(tmp, dest)\n                done", "(os.replace(tmp, dest) if not done else 1 / 0)\n                done");
    expect(script).not.toBe(RENEW_RECEIVER);
    const names = Object.keys(look());
    const r = spawnSync("python3", ["-B", "-c", script], { input: JSON.stringify({ kind: "agents", body: bundle({ files: [file("~/.aws/credentials", "n"), file("~/.aws/config", "n")] }) }), encoding: "utf-8", env: { ...process.env, HOME: home } });
    expect(r.stdout).toContain("error:~/.aws/credentials+~/.aws/config:");
    expect([read(".aws/credentials"), read(".aws/config")]).toEqual(["[default]\nk = old\n", "[default]\nregion = old\n"]);
    expect(Object.keys(look())).toEqual(names);
  });

  test("a transfer cut short changes nothing", () => {
    machine();
    const whole = JSON.stringify({ kind: "claude", body: claude("new") });
    nothingWritten(() => { for (const n of [0, 5, whole.length - 1]) expect(raw(whole.slice(0, n))).toMatchObject({ status: 1, pushed: false }); });
  });

  test("while another writer holds the lock nothing is written, and an unchanged login does not wait for it", () => {
    machine();
    put(".codecast/mirror.lock", JSON.stringify({ pid: process.pid, token: "other" }));
    nothingWritten(() => {
      expect(push("claude", claude("old")).pushed).toBe(true);
      expect(push("claude", claude("new")).pushed).toBe(false);
    });
  });
});
