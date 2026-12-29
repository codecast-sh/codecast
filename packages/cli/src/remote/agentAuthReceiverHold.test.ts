/**
 * The agent-login receiver on a machine whose never-touch list holds it: a push still writes logins, and deletes
 * nothing. What it may still write there: a login this device pushed, and what is missing. Its python reading of the list answers as heldReason does, over every shape the file can have.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { machineCopies } from "@codecast/shared/contracts";
import { heldReason, treePolicyFile } from "../workspace/treePolicy.js";
import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py";
import { RENEW_RECEIVER } from "./renewOnly.py";
import { parseAgentAuthReceiverOutput } from "./session-move";
import { type AgentAuthBundle } from "./agentAuth";
import { keptLoginNote } from "./agentAuthOutcome";

const python3 = spawnSync("python3", ["--version"], { encoding: "utf-8" }).status === 0;
const d = python3 ? describe : describe.skip;

let dir: string, home: string;
const saved = { HOME: process.env.HOME, CODECAST_DIR: process.env.CODECAST_DIR };
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-auth-hold-")));
  home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  fs.mkdirSync(path.join(home, "real", "run"), { recursive: true });
  fs.symlinkSync(path.join(home, "real"), path.join(home, "link"));
  // heldReason reads the list the receiver reads, and expands ~ to the same home.
  process.env.HOME = home;
  process.env.CODECAST_DIR = path.join(home, ".codecast");
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(dir, { recursive: true, force: true });
});

const setList = (list: unknown) => fs.writeFileSync(path.join(home, ".codecast", "host-trees.json"), typeof list === "string" ? list : JSON.stringify(list));
const at = (rel: string) => path.join(home, rel);
const read = (rel: string) => fs.readFileSync(at(rel), "utf-8");
const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); };

/** The receiver's own held() for each target, from its source with main() left out. */
function pythonHeld(targets: string[]): boolean[] {
  const script = AGENT_AUTH_RECEIVER.replace("sys.exit(main())", "print(json.dumps([held(t) for t in json.loads(sys.argv[1])]))");
  // The language of an ssh session: the list is still read as UTF-8.
  const r = spawnSync("python3", ["-c", script, JSON.stringify(targets)], { encoding: "utf-8", env: { ...process.env, HOME: home, LC_ALL: "C", LANG: "C" }, timeout: 30_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

function run(bundle: Partial<AgentAuthBundle> & Record<string, unknown>) {
  fs.writeFileSync(at(".codecast/config.json"), JSON.stringify({ user_id: "U", auth_token: "t" }));
  const full = { origin: { user_id: "U", device_id: "D", pushed_at: "2026-12-27T21:00:00Z" }, files: [], absent: [], codexTrustPaths: [], ...bundle };
  const r = spawnSync("/bin/sh", ["-c", "umask 077; python3 -c \"$0\"", AGENT_AUTH_RECEIVER], {
    input: JSON.stringify(full), encoding: "utf-8", env: { ...process.env, HOME: home, CAST_MIRROR_LOCK_WAIT: "2" }, timeout: 30_000,
  });
  expect(r.stderr).toBe("");
  return parseAgentAuthReceiverOutput(r.stdout ?? "", r.status, r.stderr ?? "");
}

const CODEX_ACCOUNTS = [".codecast/codex-accounts/a.json", ".codecast/codex-accounts.json", ".codecast/codex-usage-accounts.json"];
const stamp = () => JSON.parse(read(".codecast/agent-auth-origin.json")).files;

/** D pushed an opencode login and a codex login before; the host has its Codex account snapshots. */
function before(): void {
  put(".local/share/opencode/auth.json", "{\"old\":1}");
  put(".codex/auth.json", "{\"old\":1}");
  for (const f of CODEX_ACCOUNTS) put(f, "snapshot");
  fs.writeFileSync(at(".codecast/agent-auth-origin.json"), JSON.stringify({ user_id: "U", device_id: "D", files: { "~/.local/share/opencode/auth.json": "D", "~/.codex/auth.json": "D" } }));
}
const push = () => run({ files: [{ path: "~/.codex/auth.json", content: "{\"new\":1}", mode: 0o600 }], absent: ["~/.local/share/opencode/auth.json"] });

d("a push to a held machine deletes nothing", () => {
  test("held: the Codex login is written, the three Codex account paths and a login gone from the sender stay, with its owner", () => {
    before();
    setList({ hold: { host: "records are being kept" } });
    const r = push();
    expect(r).toMatchObject({ pushed: true, files: 1, deleted: 0 });
    expect(read(".codex/auth.json")).toBe("{\"new\":1}");
    for (const f of CODEX_ACCOUNTS) expect(read(f)).toBe("snapshot");
    expect(read(".local/share/opencode/auth.json")).toBe("{\"old\":1}");
    expect(stamp()).toEqual({ "~/.codex/auth.json": "D", "~/.local/share/opencode/auth.json": "D" });
    expect(r.kept.sort()).toEqual(["~/.codecast/codex-accounts held", "~/.codecast/codex-accounts.json held", "~/.codecast/codex-usage-accounts.json held", "~/.local/share/opencode/auth.json held"]);
    expect(keptLoginNote(r.kept[0]!)).toContain("keeps its records");
  });

  test("once the hold is lifted, the same push deletes as before", () => {
    before();
    setList({ hold: { host: "records are being kept" } });
    push();
    setList({ archive: { on: false, idle_days: 3 }, hold: { host: false, paths: [] } });
    const r = push();
    expect(r).toMatchObject({ pushed: true, deleted: 1, kept: [] });
    expect(fs.existsSync(at(".local/share/opencode/auth.json"))).toBe(false);
    for (const f of CODEX_ACCOUNTS) expect(fs.existsSync(at(f))).toBe(false);
    expect(stamp()).toEqual({ "~/.codex/auth.json": "D" });
  });

  test("not held: as today", () => {
    before();
    const r = push();
    expect(r).toMatchObject({ pushed: true, files: 1, deleted: 1, kept: [] });
    for (const f of CODEX_ACCOUNTS) expect(fs.existsSync(at(f))).toBe(false);
  });

  test("a hold set while the receiver waits for the lock counts", async () => {
    before();
    fs.writeFileSync(at(".codecast/config.json"), JSON.stringify({ user_id: "U", auth_token: "t" }));
    // A live holder of the mirror lock: this test's own process.
    fs.writeFileSync(at(".codecast/mirror.lock"), JSON.stringify({ pid: process.pid, token: "test", at: "2026-12-27T21:00:00Z" }));
    const full = { origin: { user_id: "U", device_id: "D", pushed_at: "2026-12-27T21:00:00Z" }, files: [{ path: "~/.codex/auth.json", content: "{\"new\":1}", mode: 0o600 }], absent: ["~/.local/share/opencode/auth.json"], codexTrustPaths: [] };
    const child = Bun.spawn(["/bin/sh", "-c", "umask 077; python3 -c \"$0\"", AGENT_AUTH_RECEIVER], { stdin: new Blob([JSON.stringify(full)]), stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: home, CAST_MIRROR_LOCK_WAIT: "30" } });
    await new Promise((r) => setTimeout(r, 1500));
    setList({ hold: { host: "records are being kept" } });
    fs.rmSync(at(".codecast/mirror.lock"));
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(stderr).toBe("");
    expect(parseAgentAuthReceiverOutput(stdout, await child.exited, stderr)).toMatchObject({ pushed: true, files: 1, deleted: 0 });
    for (const f of CODEX_ACCOUNTS) expect(read(f)).toBe("snapshot");
    expect(read(".local/share/opencode/auth.json")).toBe("{\"old\":1}");
  }, 60_000);

  test("a list that cannot be read holds everything", () => {
    before();
    setList("{ hold");
    expect(push()).toMatchObject({ pushed: true, deleted: 0 });
    for (const f of CODEX_ACCOUNTS) expect(read(f)).toBe("snapshot");
  });

  test("a path entry holds what is under it, and only that", () => {
    before();
    setList({ hold: { paths: ["~/.codecast"] } });
    const r = push();
    for (const f of CODEX_ACCOUNTS) expect(read(f)).toBe("snapshot");
    expect(fs.existsSync(at(".local/share/opencode/auth.json"))).toBe(false);
    expect(r.deleted).toBe(1);
  });
});

d("a push to a held machine without a records label renews its own and adds, and takes nothing away", () => {
  const codex = (last_refresh: string) => JSON.stringify({ tokens: { access_token: "made-up" }, last_refresh });
  const codexFile = (day: string) => ({ path: "~/.codex/auth.json", content: codex(day), mode: 0o600, last_refresh: Date.parse(day) });
  const file = (p: string, content: string) => ({ path: p, content, mode: 0o600 });
  const owned = (files: Record<string, string>) => put(".codecast/agent-auth-origin.json", JSON.stringify({ user_id: "U", device_id: "D", files }));
  const settings = () => JSON.parse(read(".claude/settings.json"));
  const manifest = () => JSON.parse(read(".codecast/mirrored-claude-env.json"));
  const machine = () => {
    put(".codex/auth.json", codex("2026-12-10T00:00:00Z"));
    put(".gemini/oauth_creds.json", "gemini-old");
    put(".grok/auth.json", "made there");
    put(".kube/config", "E's");
    owned({ "~/.codex/auth.json": "D", "~/.gemini/oauth_creds.json": "D", "~/.kube/config": "E" });
    put(".claude/settings.json", JSON.stringify({ model: "x", env: { OWN: "own", SAME_API_KEY: "s", OTHER_API_KEY: "value-there", GONE_API_KEY: "g" } }, null, 2) + "\n");
    put(".codecast/mirrored-claude-env.json", '["GONE_API_KEY", "OTHER_API_KEY", "SAME_API_KEY"]\n');
  };

  test("a login created on the held host after both copies disappeared belongs to the host", () => {
    const login = "~/.gemini/oauth_creds.json";
    owned({ [login]: "D" });
    setList({ hold: { host: "records" } });
    expect(run({ absent: [login] })).toMatchObject({ deleted: 0, kept: [] });
    const afterAbsence = stamp();
    put(".gemini/oauth_creds.json", "host");
    const next = run({ files: [file(login, "laptop")] });
    expect(read(".gemini/oauth_creds.json")).toBe("host");
    expect(afterAbsence).toEqual({});
    expect(next.kept).toEqual([login + " host-owned"]);
  });

  test("an equal first push cannot claim a held host's own env key for the next push", () => {
    machine();
    setList({ hold: { host: "records" } });
    run({ claudeEnv: { OWN: "own" } });
    const first = manifest();
    const next = run({ claudeEnv: { OWN: "changed" } });
    expect(settings().env.OWN).toBe("own");
    expect(first).not.toContain("OWN");
    expect(next.kept).toContain("OWN env-held");
    expect(manifest()).not.toContain("OWN");
  });

  describe.each<[string, unknown]>([
    ["the whole host held", { hold: { host: "records are being kept" } }],
    ["a hold list that cannot be read", "{ hold"],
  ])("%s", (_name, list) => {
    test("our own older login is renewed, a missing one is added, one not pushed from here stays", () => {
      machine();
      setList(list);
      const r = run({ files: [codexFile("2026-12-20T00:00:00Z"), file("~/.gemini/oauth_creds.json", "gemini-new"), file("~/.grok/auth.json", "laptop's"), file("~/.kube/config", "laptop's"), file("~/.config/gh/hosts.yml", "added")] });
      expect(r).toMatchObject({ pushed: true, files: 3, deleted: 0, kept: ["~/.grok/auth.json host-owned", "~/.kube/config other-mac"] });
      expect(read(".codex/auth.json")).toBe(codex("2026-12-20T00:00:00Z"));
      expect(read(".gemini/oauth_creds.json")).toBe("gemini-new");
      expect(read(".config/gh/hosts.yml")).toBe("added");
      expect(read(".grok/auth.json")).toBe("made there");
      expect(read(".kube/config")).toBe("E's");
      expect(stamp()).toMatchObject({ "~/.config/gh/hosts.yml": "D", "~/.kube/config": "E" });
    });

    test("a newer login stays byte for byte", () => {
      machine();
      setList(list);
      const there = read(".codex/auth.json");
      expect(run({ files: [codexFile("2026-12-01T00:00:00Z")] })).toMatchObject({ files: 0, kept: ["codex host-fresher"] });
      expect(read(".codex/auth.json")).toBe(there);
    });

    const env = { SAME_API_KEY: "s", OTHER_API_KEY: "value-here", NEW_API_KEY: "n", OWN: "value-laptop" };

    test("env: a key the manifest lists is renewed and a missing one added, both named without their values", () => {
      machine();
      setList(list);
      const r = run({ claudeEnv: env });
      expect(settings().env).toMatchObject({ OTHER_API_KEY: "value-here", NEW_API_KEY: "n", SAME_API_KEY: "s" });
      expect(r.env).toEqual(["NEW_API_KEY", "OTHER_API_KEY", "SAME_API_KEY"]);
      expect(JSON.stringify(r)).not.toContain("value-");
    });

    test("env: a key with another value that the manifest does not list keeps it, and is named without its value", () => {
      machine();
      setList(list);
      const r = run({ claudeEnv: env });
      expect(settings().env.OWN).toBe("own");
      expect(r.kept).toContain("OWN env-held");
      expect(keptLoginNote("OWN env-held")).toStartWith("OWN in the host's");
      expect(manifest()).not.toContain("OWN");
    });

    test("env: no key is removed, not even by an empty value or an empty push, and what stayed goes once the hold is lifted", () => {
      machine();
      setList(list);
      const there = settings();
      expect(run({ claudeEnv: { SAME_API_KEY: "s", OTHER_API_KEY: "" }, envGone: ["GONE_API_KEY"] }).kept).toEqual(["OTHER_API_KEY env-held", "GONE_API_KEY env-held"]);
      expect(settings()).toEqual(there);
      run({ claudeEnv: {}, envGone: ["SAME_API_KEY", "OTHER_API_KEY", "GONE_API_KEY"] });
      expect(settings()).toEqual(there);
      expect(manifest()).toEqual(["GONE_API_KEY", "OTHER_API_KEY", "SAME_API_KEY"]);
      setList({});
      run({ claudeEnv: { SAME_API_KEY: "s" }, envGone: ["OTHER_API_KEY", "GONE_API_KEY"] });
      expect(settings()).toEqual({ model: "x", env: { OWN: "own", SAME_API_KEY: "s" } });
    });

    test("env: a manifest that cannot be read lists nothing: no other value is renewed, no key removed, a missing one added", () => {
      machine();
      put(".codecast/mirrored-claude-env.json", "[ broken");
      setList(list);
      const there = settings();
      const r = run({ claudeEnv: env });
      expect(settings()).toEqual({ ...there, env: { ...there.env, NEW_API_KEY: "n" } });
      expect(r.kept).toEqual(["OWN env-held", "OTHER_API_KEY env-held"]);
    });

    test("a settings file that cannot be merged with stays byte for byte", () => {
      machine();
      setList(list);
      for (const bytes of [Buffer.from([0x7b, 0xff, 0x7d]), Buffer.from('{"env":["not a map"]}'), Buffer.from("{ broken")]) {
        fs.writeFileSync(at(".claude/settings.json"), bytes);
        run({ claudeEnv: { NEW_API_KEY: "n" } });
        expect(fs.readFileSync(at(".claude/settings.json")).equals(bytes)).toBe(true);
      }
    });

    test("the AWS pair: ours is renewed, another laptop's or one under another setting stays", () => {
      const pair = (t: string) => [file("~/.aws/credentials", `c ${t}`), file("~/.aws/config", `f ${t}`)];
      const both = () => [read(".aws/credentials"), read(".aws/config")];
      const pin = (profiles: string[] | null, set_at: number) => ({ awsPin: { profiles, set_at } });
      const start = (owner: string) => {
        put(".aws/credentials", "c old");
        put(".aws/config", "f old");
        put(".codecast/aws-profiles.json", '{"profiles":["work"],"set_at":5}\n');
        owned({ "~/.aws/credentials": owner, "~/.aws/config": owner });
      };
      setList(list);
      expect(run({ files: pair("first"), ...pin(["work"], 5) })).toMatchObject({ files: 2, kept: [] });
      expect(both()).toEqual(["c first", "f first"]);
      start("D");
      expect(run({ files: pair("new"), ...pin(["work"], 9) })).toMatchObject({ files: 2, kept: [] });
      expect(both()).toEqual(["c new", "f new"]);
      start("E");
      expect(run({ files: pair("new"), ...pin(["work"], 9) }).kept.sort()).toEqual(["~/.aws/config other-mac", "~/.aws/credentials other-mac"]);
      expect(both()).toEqual(["c old", "f old"]);
      start("D");
      expect(run({ files: pair("narrow"), ...pin(["other"], 9) })).toMatchObject({ files: 0, kept: ["~/.aws other-profiles"] });
      expect(both()).toEqual(["c old", "f old"]);
      expect(JSON.parse(read(".codecast/aws-profiles.json"))).toEqual({ profiles: ["work"], set_at: 5 });
    });
  });

  test("not held: env keys and another laptop's AWS pair go as before", () => {
    machine();
    const r = run({ claudeEnv: { SAME_API_KEY: "s", OTHER_API_KEY: "value-here" }, envGone: ["GONE_API_KEY"] });
    expect(settings().env).toEqual({ OWN: "own", SAME_API_KEY: "s", OTHER_API_KEY: "value-here" });
    expect(r.kept).toEqual([]);
    put(".aws/credentials", "c old");
    put(".aws/config", "f old");
    owned({ "~/.aws/credentials": "E", "~/.aws/config": "E" });
    expect(run({ files: [file("~/.aws/credentials", "c new"), file("~/.aws/config", "f new")], awsPin: { profiles: ["work"], set_at: 9 } })).toMatchObject({ files: 2, kept: [] });
    expect(read(".aws/credentials")).toBe("c new");
  });
});

d("a hold does not stop the renewal a machine kept for its records still gets", () => {
  const renew = (body: unknown) => {
    const r = spawnSync("/bin/sh", ["-c", "umask 077; python3 -c \"$0\"", RENEW_RECEIVER], {
      input: JSON.stringify({ kind: "agents", body }), encoding: "utf-8", env: { ...process.env, HOME: home, CAST_MIRROR_LOCK_WAIT: "2" }, timeout: 30_000,
    });
    expect(r.stderr).toBe("");
    return parseAgentAuthReceiverOutput(r.stdout ?? "", r.status, r.stderr ?? "");
  };
  const codex = (last_refresh: string) => JSON.stringify({ tokens: { access_token: "made-up" }, last_refresh });

  test("the whole host held: a login this device pushed, still there and older, is renewed, and nothing is deleted", () => {
    // The label that sends a push down this path.
    expect(machineCopies({ reserved_for: "records: kept as they are" }).signIns).toBe("renewals");
    before();
    put(".codex/auth.json", codex("2026-12-01T00:00:00Z"));
    fs.writeFileSync(at(".codecast/config.json"), JSON.stringify({ user_id: "U", auth_token: "t" }));
    setList({ hold: { host: "records are being kept" } });
    expect(heldReason(at(".codex/auth.json"))).not.toBeNull();
    const newer = codex("2026-12-20T00:00:00Z");
    const r = renew({
      origin: { user_id: "U", device_id: "D", pushed_at: "2026-12-27T21:00:00Z" },
      files: [{ path: "~/.codex/auth.json", content: newer, mode: 0o600, last_refresh: Date.parse("2026-12-20T00:00:00Z") }],
      absent: ["~/.local/share/opencode/auth.json"], codexTrustPaths: [],
    });
    expect(r).toMatchObject({ pushed: true, files: 1, deleted: 0, kept: [] });
    expect(r.errors).toBeUndefined();
    expect(read(".codex/auth.json")).toBe(newer);
    for (const f of CODEX_ACCOUNTS) expect(read(f)).toBe("snapshot");
    expect(read(".local/share/opencode/auth.json")).toBe("{\"old\":1}");
  });
});

d("the receiver reads the never-touch list as heldReason does", () => {
  const targets = () => [at("real/run"), at(".codecast/codex-accounts"), at(".local/share/opencode/auth.json")];
  const both = () => {
    const mine = pythonHeld(targets());
    expect(mine).toEqual(targets().map((t) => heldReason(t) !== null));
    return mine;
  };

  test("no list, and a list that is not a readable file", () => {
    expect(treePolicyFile()).toBe(at(".codecast/host-trees.json"));
    expect(both()).toEqual([false, false, false]);
    fs.mkdirSync(at(".codecast/host-trees.json"));
    expect(both()).toEqual([true, true, true]);
  });

  test.each<[string, unknown]>([
    ["nothing held", { archive: { on: true, idle_days: 3 }, hold: { host: false, paths: [] } }],
    ["an empty object", {}],
    ["nulls", { archive: null, hold: null }],
    ["the host, with a reason", { hold: { host: "why" } }],
    ["the host, true", { hold: { host: true } }],
    ["the host, an empty reason", { hold: { host: "" } }],
    ["the host, a number", { hold: { host: 1 } }],
    ["the host, zero", { hold: { host: 0 } }],
    ["the folder itself", { hold: { paths: ["~/real/run"] } }],
    ["a folder over it", { hold: { paths: ["~/real"] } }],
    ["a folder in it", { hold: { paths: [{ path: "~/real/run/runs/r1", reason: "why" }] } }],
    ["through a link", { hold: { paths: ["~/link/run"] } }],
    ["everything", { hold: { paths: ["/"] } }],
    ["another folder", { hold: { paths: ["~/real/runs", "~/other"] } }],
    ["the codecast folder", { hold: { paths: ["~/.codecast"] } }],
    ["a relative path", { hold: { paths: ["real/run"] } }],
    ["two leading slashes over it", { hold: { paths: ["//HOME/real"] } }],
    ["a reason that is not ASCII", { hold: { paths: [{ path: "~/other", reason: "réservé ✓" }] } }],
    ["one bad entry among good ones", { hold: { paths: ["~/other", { path: 1 }] } }],
    ["an entry with an unknown key", { hold: { paths: [{ path: "~/other", why: "x" }] } }],
    ["a reason that is no text", { hold: { paths: [{ path: "~/other", reason: 1 }] } }],
    ["a reason that is null", { hold: { paths: [{ path: "~/other", reason: null }] } }],
    ["paths that are no list", { hold: { paths: "~/other" } }],
    ["an unknown key", { holds: {} }],
    ["an unknown key in hold", { hold: { hosts: true } }],
    ["an unknown key in archive", { archive: { days: 1 } }],
    ["archive.on that is no answer", { archive: { on: "yes" } }],
    ["archive.on that is a number", { archive: { on: 1 } }],
    ["too few days", { archive: { idle_days: 0 } }],
    ["days that are true", { archive: { idle_days: true } }],
    ["days that are text", { archive: { idle_days: "3" } }],
    ["a list for a file", []],
    ["null for a file", null],
  ])("%s", (_name, list) => {
    setList(JSON.stringify(list).replaceAll("HOME", home.slice(1)));
    both();
  });

  test.each([
    ["days that are Infinity", '{"archive":{"idle_days":Infinity}}'],
    ["days that are NaN", '{"archive":{"idle_days":NaN}}'],
    ["days that are -Infinity", '{"archive":{"idle_days":-Infinity}}'],
  ])("%s, which is no JSON", (_name, text) => {
    setList(text);
    expect(both()).toEqual([true, true, true]);
  });

  test("two leading slashes hold what is under them", () => {
    setList({ hold: { paths: [`/${home}/real`] } });
    expect(both()).toEqual([true, false, false]);
  });

  test("text that is no JSON", () => {
    setList("{ hold");
    expect(both()).toEqual([true, true, true]);
  });
});
