// A login that is gone on this laptop, from the laptop's look to the file on the machine it was sent to. All logins are invented.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bundleHash, collectAgentAuthBundle } from "./agentAuth";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py";
import { readKeyStore } from "./loginRounds";
import { answerGoneLogins, GONE_FOR_GOOD_MS, HEARD_MS, KEY_STORE, loginsGoneForGood, LoginWatch, readSeenLogins, stillGoing, type Heard } from "./loginsGone";
import { parseAgentAuthReceiverOutput } from "./session-move";

// Each round starts python: on a busy machine a test of several rounds takes longer than the default 5 s.
setDefaultTimeout(30_000);

const T = Date.parse("2026-12-29T12:00:00Z"), MIN = 60_000, HOUR = 60 * MIN;
const PI = "~/.pi/agent/auth.json", KEY = "env:XAI_API_KEY";
let dir: string, home: string, there: string, state: string, watch: LoginWatch, heard: Heard;

const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const here = (rel: string, text: string) => put(home, rel, text);
const drop = (rel: string) => fs.rmSync(path.join(home, rel));
const login = (token: string) => here(".pi/agent/auth.json", JSON.stringify({ made: { type: "api", key: token } }));
const settings = (env: Record<string, string>) => here(".claude/settings.json", JSON.stringify({ env }));
const restart = () => { heard = {}; watch = new LoginWatch({ dir: state, home: () => home, env: {}, heard }); };
/** A look right after the server answered. */
const look = (at: number) => { heard.at = at; return watch.look(at); };

/** One round as the daemon makes it while the server answers: look, collect, and the receiver on the other machine. */
function round(at: number, device = "D") {
  const { bundle, skipped, envSkipped } = collectAgentAuthBundle({ home, env: {}, now: at, userId: "U", deviceId: device, hostHome: "/home/ubuntu", gone: look(at) });
  const r = spawnSync("python3", ["-c", AGENT_AUTH_RECEIVER], { input: JSON.stringify(bundle), encoding: "utf-8", env: { ...process.env, HOME: there, PYTHONDONTWRITEBYTECODE: "1", CAST_MIRROR_LOCK_WAIT: "2" }, timeout: 30_000 });
  expect(r.stderr).toBe("");
  return { ...parseAgentAuthReceiverOutput(r.stdout, r.status, r.stderr), bundle, skipped, envSkipped };
}
const theirs = () => { try { return JSON.parse(fs.readFileSync(path.join(there, ".pi/agent/auth.json"), "utf-8")).made.key as string; } catch { return null; } };
const theirKeys = () => Object.keys(JSON.parse(fs.readFileSync(path.join(there, ".claude/settings.json"), "utf-8")).env ?? {});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "logins-gone-"));
  [home, there] = [path.join(dir, "laptop"), path.join(dir, "machine")];
  state = path.join(home, ".codecast");
  for (const d of [state, path.join(there, ".codecast")]) fs.mkdirSync(d, { recursive: true });
  put(there, ".codecast/config.json", '{"user_id":"U"}');
  restart();
  login("first");
  settings({ XAI_API_KEY: "made-up", OPENROUTER_API_KEY: "made-up" });
  here(".codecast/provider-keys.json", '{"openai":"made-up"}');
  round(T);
  expect(theirs()).toBe("first");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("a login file", () => {
  test("gone for a minute and back: it stays there, and the new one replaces it", () => {
    drop(".pi/agent/auth.json");
    expect(round(T + MIN).deleted).toBe(0);
    expect(theirs()).toBe("first");
    login("second");
    round(T + 2 * MIN);
    expect(theirs()).toBe("second");
    expect(readSeenLogins(state)[PI]).toEqual({ had: true });
  });

  test("gone for 23 hours it stays, for 25 it goes, across a restart of the daemon", () => {
    drop(".pi/agent/auth.json");
    const waiting = round(T);
    restart();
    expect(round(T + 23 * HOUR).deleted).toBe(0);
    expect(theirs()).toBe("first");
    restart();
    const r = round(T + 25 * HOUR);
    expect(r.deleted).toBe(1);
    expect(theirs()).toBeNull();
    // The one-minute round sends only what changed, and this did.
    expect(bundleHash(r.bundle)).not.toBe(bundleHash(waiting.bundle));
  });

  test("back in between, then gone again: the 24 hours start anew", () => {
    drop(".pi/agent/auth.json");
    round(T);
    login("second");
    watch.look(T + 20 * HOUR);
    drop(".pi/agent/auth.json");
    round(T + 21 * HOUR);
    expect(round(T + 26 * HOUR).deleted).toBe(0);
    expect(round(T + 21 * HOUR + GONE_FOR_GOOD_MS).deleted).toBe(1);
  });

  test("there but not readable: not gone, and nothing is sent for it", () => {
    drop(".pi/agent/auth.json");
    // A link that leads nowhere, and a folder in its place: neither depends on who runs the test.
    fs.symlinkSync(path.join(dir, "not-mounted"), path.join(home, ".pi/agent/auth.json"));
    for (const at of [T, T + 25 * HOUR]) {
      const r = round(at);
      expect(r.deleted).toBe(0);
      expect(r.skipped).toContainEqual({ id: "pi", reason: "cannot be read" });
    }
    drop(".pi/agent/auth.json");
    fs.mkdirSync(path.join(home, ".pi/agent/auth.json"));
    round(T + 26 * HOUR);
    expect(round(T + 52 * HOUR).deleted).toBe(0);
    expect(theirs()).toBe("first");
  });

  test("a clock set back, a damaged record and one that cannot be written only make it wait longer", () => {
    drop(".pi/agent/auth.json");
    watch.look(T + 10 * HOUR);
    watch.look(T);
    expect(look(T + 23 * HOUR).has(PI)).toBe(false);
    fs.writeFileSync(path.join(state, "logins-gone.json"), '{"~/.pi');
    restart();
    expect(look(T + 30 * HOUR).has(PI)).toBe(false);
    fs.rmSync(path.join(state, "logins-gone.json"));
    fs.mkdirSync(path.join(state, "logins-gone.json"));
    restart();
    expect(look(T + 40 * HOUR).has(PI)).toBe(false);
    expect(look(T + 64 * HOUR).has(PI)).toBe(true);
  });

  test("a push without the laptop's record removes nothing", () => {
    drop(".pi/agent/auth.json");
    expect(collectAgentAuthBundle({ home, env: {}, userId: "U", deviceId: "D" }).bundle.absent).toEqual([]);
  });

  test("another laptop that never had it removes nothing, however long it lacks it", () => {
    drop(".pi/agent/auth.json");
    round(T, "E");
    expect(round(T + 25 * HOUR, "E").deleted).toBe(0);
    expect(theirs()).toBe("first");
  });
});

describe("the person's answer", () => {
  test("a login whose time ran out while the laptop was away stays until the server was asked again", () => {
    drop(".pi/agent/auth.json");
    settings({});
    drop(".codecast/provider-keys.json");
    const names = [KEY_STORE, KEY, PI], late = T + 25 * HOUR, going = (at: number) => names.filter((n) => watch.look(at).has(n));
    look(T);
    // Asked before the time ran out, or too long ago, or by a clock that was set back since.
    for (const at of [undefined, T, T + GONE_FOR_GOOD_MS - 1, late - HEARD_MS - 1, late + 1]) {
      heard.at = at;
      expect(going(late)).toEqual([]);
    }
    heard.at = late - HEARD_MS;
    expect(going(late)).toEqual(names);
    expect(loginsGoneForGood(state, late, heard).has(PI)).toBe(true);
    // A process beside the daemon, and the daemon after a restart, have not asked.
    expect(names.filter((n) => loginsGoneForGood(state, late).has(n))).toEqual([]);
    restart();
    expect(going(late)).toEqual([]);
  });

  test("a Keep that arrives during a round spares the machines not reached yet", () => {
    drop(".pi/agent/auth.json");
    settings({ OPENROUTER_API_KEY: "made-up" });
    look(T);
    const late = T + 25 * HOUR;
    const { bundle } = collectAgentAuthBundle({ home, env: {}, now: late, userId: "U", deviceId: "D", gone: look(late) });
    expect(bundle.absent).toContain(PI);
    expect(bundle.envGone).toEqual(["XAI_API_KEY"]);
    expect(stillGoing(bundle, watch.look(late))).toEqual(bundle);
    answerGoneLogins(state, { [PI]: T, [KEY]: T }, "keep");
    expect(stillGoing(bundle, watch.look(late))).toEqual({ ...bundle, absent: bundle.absent.filter((p) => p !== PI), envGone: [] });
  });

  test("a confirmed sign-out removes it at the next round, read by another process too", () => {
    drop(".pi/agent/auth.json");
    round(T);
    expect(loginsGoneForGood(state, T + MIN).has(PI)).toBe(false);
    expect(answerGoneLogins(state, { [PI]: T }, "remove")).toBe(true);
    expect(loginsGoneForGood(state, T + MIN).has(PI)).toBe(true);
    expect(round(T + MIN).deleted).toBe(1);
  });

  test("it means nothing once the login was back", () => {
    drop(".pi/agent/auth.json");
    round(T);
    answerGoneLogins(state, { [PI]: T }, "remove");
    login("second");
    round(T + MIN);
    drop(".pi/agent/auth.json");
    expect(round(T + 2 * MIN).deleted).toBe(0);
    expect(theirs()).toBe("second");
    expect(answerGoneLogins(state, { [PI]: T }, "remove")).toBe(false);
  });

  test("keep: it stays past the 24 hours, until the login was back", () => {
    drop(".pi/agent/auth.json");
    round(T);
    expect(answerGoneLogins(state, { [PI]: T }, "keep")).toBe(true);
    expect(round(T + 100 * HOUR).deleted).toBe(0);
    login("second");
    watch.look(T + 101 * HOUR);
    drop(".pi/agent/auth.json");
    watch.look(T + 102 * HOUR);
    expect(round(T + 127 * HOUR).deleted).toBe(1);
  });
});

describe("a key in settings.json", () => {
  const BOTH = ["XAI_API_KEY", "OPENROUTER_API_KEY"];

  test("a file that is half written, or gone for a moment, takes no key away", () => {
    here(".claude/settings.json", '{"env":{"XAI_API');
    for (const at of [T, T + 25 * HOUR]) {
      const r = round(at);
      expect("claudeEnv" in r.bundle).toBe(false);
      expect(r.envSkipped).toEqual([{ key: "settings.json", reason: "malformed" }]);
    }
    drop(".claude/settings.json");
    round(T + 26 * HOUR);
    round(T + 49 * HOUR);
    expect(theirKeys().sort()).toEqual([...BOTH].sort());
  });

  test("a key taken out goes after 24 hours, alone, and stays on record there until then", () => {
    settings({ OPENROUTER_API_KEY: "made-up" });
    round(T);
    expect(theirKeys().sort()).toEqual([...BOTH].sort());
    expect(JSON.parse(fs.readFileSync(path.join(there, ".codecast/mirrored-claude-env.json"), "utf-8"))).toEqual([...BOTH].sort());
    expect(round(T + 25 * HOUR).bundle.envGone).toEqual(["XAI_API_KEY"]);
    expect(theirKeys()).toEqual(["OPENROUTER_API_KEY"]);
  });

  test("a laptop that never had the key does not remove another one's", () => {
    fs.rmSync(path.join(state, "logins-gone.json"));
    settings({});
    restart();
    round(T);
    round(T + 25 * HOUR);
    expect(theirKeys().sort()).toEqual([...BOTH].sort());
    expect(readSeenLogins(state)[KEY]).toBeUndefined();
  });
});

describe("the provider key store", () => {
  test("missing, it clears the others only after 24 hours, and only from a laptop that had one", () => {
    drop(".codecast/provider-keys.json");
    watch.look(T);
    expect(look(T + 23 * HOUR).has(KEY_STORE)).toBe(false);
    expect(look(T + 24 * HOUR).has(KEY_STORE)).toBe(true);
    fs.rmSync(path.join(state, "logins-gone.json"));
    restart();
    watch.look(T);
    expect(look(T + 25 * HOUR).has(KEY_STORE)).toBe(false);
  });

  test("half written, it is not sent, and the reason does not quote it", () => {
    const store = path.join(state, "provider-keys.json");
    fs.writeFileSync(store, '{"openai":"made-up');
    expect(() => readKeyStore(store)).toThrow(/^it is damaged$/);
    fs.rmSync(store);
    expect(readKeyStore(store)).toBeNull();
  });
});

test("an old laptop's push still removes at once; what a new one sends after it follows the new rule", () => {
  // The old receiver came with the old laptop: a machine cannot guard against it.
  login("second");
  round(T);
  drop(".pi/agent/auth.json");
  const old = { origin: { user_id: "U", device_id: "OLD", pushed_at: "t" }, files: [], absent: [PI], claudeEnv: {}, codexTrustPaths: [] };
  spawnSync("python3", ["-c", AGENT_AUTH_RECEIVER], { input: JSON.stringify(old), env: { ...process.env, HOME: there, PYTHONDONTWRITEBYTECODE: "1" } });
  expect(theirs()).toBe("second");
  expect(round(T + MIN).deleted).toBe(0);
  expect(theirs()).toBe("second");
});
