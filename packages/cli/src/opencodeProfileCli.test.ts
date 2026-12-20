import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { pollUntil } from "./test-helpers/pollUntil.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Database } from "bun:sqlite";
import { Command } from "commander";
import { groupForToken } from "./commandGroupLookup.js";
import { childDone, spawn } from "./proc.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { opencodeProfileDirs, opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import { removedOpencodeProfileOfSession } from "./opencodeStorage.js";
import {
  addOpencodeProfile,
  consoleIo,
  listOpencodeProfiles,
  profileLiveness,
  opencodeMajorVersion,
  opencodeProcessesFromPs,
  registerOpencodeCommand,
  removeOpencodeProfile,
  type ProcessInfo,
  type ProcessReader,
  type ProfileIo,
} from "./opencodeProfileCli.js";

let root: string;
let stub: string;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-cli-"));
  stub = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-stub-"));
  pointCodecastDir(root);
  process.env.PATH = `${stub}:/usr/bin:/bin`;
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(stub, { recursive: true, force: true });
});

const posix = process.platform === "win32" ? describe.skip : describe;

/** The machine's process table as these tests see it: no opencode process anywhere. A test that is not about
 *  liveness passes this instead of reading the real one, whose `ps eww` on a loaded Mac is slow or fails: a failed
 *  read adds the "could not check" line, and a slow one reorders two concurrent adds. */
const noProcesses: ProcessReader = async () => [];

/** The probe's `live` answer as a boolean, for the tests that only ask that. */
const liveSessionInProfile = async (id: string, read?: ProcessReader): Promise<boolean> => (await profileLiveness(id, read)) === "live";

/** A stand-in `opencode` on PATH: answers --version from a file, and for any other call records its argv and
 *  environment next to itself and exits as the exit file says. It never reads a key. */
function installStub(opts: { version?: string; exit?: number } = {}): void {
  fs.writeFileSync(path.join(stub, "version"), `${opts.version ?? "opencode v2.5.1"}\n`);
  fs.writeFileSync(path.join(stub, "exit"), String(opts.exit ?? 0));
  fs.writeFileSync(path.join(stub, "opencode"), [
    "#!/bin/sh",
    'dir="$(dirname "$0")"',
    'if [ "$1" = "--version" ]; then cat "$dir/version"; exit 0; fi',
    'printf "%s\\n" "$@" > "$dir/argv"',
    'env > "$dir/env"',
    'exit "$(cat "$dir/exit")"',
    "",
  ].join("\n"), { mode: 0o755 });
}
const stubRan = (): boolean => fs.existsSync(path.join(stub, "argv"));
const stubArgv = (): string[] => fs.readFileSync(path.join(stub, "argv"), "utf8").trimEnd().split("\n");
const stubEnv = (): Record<string, string> =>
  Object.fromEntries(fs.readFileSync(path.join(stub, "env"), "utf8").trimEnd().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

type Captured = { io: ProfileIo; out: string[]; err: string[]; asked: string[] };
function capture(answer = false, canAsk = true): Captured {
  const c: Captured = { out: [], err: [], asked: [], io: undefined as never };
  c.io = { out: (l) => c.out.push(l), err: (l) => c.err.push(l), canAsk: () => canAsk, confirm: async (q) => { c.asked.push(q); return answer; } };
  return c;
}

const modeOf = (p: string): number => fs.statSync(p).mode & 0o777;
/** A value no real key looks like, built at runtime so no key-shaped literal sits in the source. */
const fake = (name: string): string => `fake-${Buffer.from(name).toString("hex")}`;
const profileDir = (id: string): string => opencodeProfileDirs(id).dir;
/** A profile as a finished login leaves it. */
function profile(id: string, file = "data/opencode/auth.bin"): void {
  fs.mkdirSync(path.join(profileDir(id), "data", "opencode"), { recursive: true });
  fs.writeFileSync(path.join(profileDir(id), file), "x");
}

describe("the version", () => {
  test("is read from what OpenCode prints", () => {
    expect(opencodeMajorVersion("opencode v2.5.1\n")).toBe(2);
    expect(opencodeMajorVersion("2.6.4")).toBe(2);
    expect(opencodeMajorVersion("1.18.31")).toBe(1);
    expect(opencodeMajorVersion("v10.0.0")).toBe(10);
    expect(opencodeMajorVersion("")).toBeNull();
    expect(opencodeMajorVersion("opencode: command not found")).toBeNull();
    expect(opencodeMajorVersion("opencode v2.5.1-beta.1\n")).toBe(2);
  });

  test("a warning line that holds a version number is never read as the version", () => {
    expect(opencodeMajorVersion("warning: node 18.2.0 is deprecated\nopencode v2.5.1\n")).toBe(2);
    expect(opencodeMajorVersion("opencode v2.5.1\nnote: update to 3.0.0 is available\n")).toBe(2);
    expect(opencodeMajorVersion("warning: node 18.2.0 is deprecated\n")).toBeNull();
    expect(opencodeMajorVersion("update from 1.9.9 to 2.0.0 now")).toBeNull();
  });
});

posix("cast opencode profile add", () => {
  test("makes an owner-only XDG tree, signs in with --standalone under the profile environment, and says where the folder is", async () => {
    installStub();
    const c = capture();
    expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(0);
    const { dir, data, config, state } = opencodeProfileDirs("work");
    for (const d of [opencodeProfilesRoot(), dir, data, config, state, path.join(data, "opencode"), path.join(config, "opencode"), path.join(state, "opencode")]) {
      expect(fs.statSync(d).isDirectory()).toBe(true);
      expect(modeOf(d)).toBe(0o700);
    }
    expect(stubArgv()).toEqual(["auth", "login", "--standalone"]);
    const env = stubEnv();
    expect([env.XDG_DATA_HOME, env.XDG_CONFIG_HOME, env.XDG_STATE_HOME]).toEqual([data, config, state]);
    expect(c.err).toEqual([]);
    expect(c.out.join("\n")).toContain(dir);
    expect(c.out.join("\n")).toContain('"work" is ready');
  });

  test("the login sees none of the machine's keys, config or servers, and its argv holds no secret", async () => {
    installStub();
    // Names the code never mentions: dropped because they are not on the allowlist, not because they are listed.
    const names = [
      "OPENCODE_API_KEY", "OPENCODE_CONFIG", "OPENCODE_DB", "OPENCODE_SERVER_PASSWORD", "OPENCODE_FLAGS", "OPENROUTER_API_KEY",
      "AWS_BEARER_TOKEN_BEDROCK", "COPILOT_GITHUB_TOKEN", "AZURE_API_KEY", "AWS_ACCESS_KEY_ID", "GOOGLE_APPLICATION_CREDENTIALS",
    ];
    for (const name of names) process.env[name] = fake(name);
    process.env.XDG_DATA_HOME = "/machine/data";
    expect(await addOpencodeProfile("work", capture().io, noProcesses)).toBe(0);
    const env = stubEnv();
    for (const name of names) expect(env).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain("fake-");
    expect(env.XDG_DATA_HOME).toBe(opencodeProfileDirs("work").data);
    expect(env.AWS_SHARED_CREDENTIALS_FILE).toBe(path.join(profileDir("work"), "aws", "credentials"));
    expect(stubArgv().join(" ")).not.toContain("fake-");
    // the stub is the machine's PATH entry: the profile environment still has a PATH to find OpenCode by
    expect(env.PATH).toContain(stub);
  });

  test("OpenCode v1 is refused before any login, and no tree is left", async () => {
    installStub({ version: "1.18.31" });
    const c = capture();
    expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
    expect(c.err.join("\n")).toContain("update OpenCode to use profiles");
    expect(c.err.join("\n")).toContain("cast opencode profile add work");
    expect(stubRan()).toBe(false);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("an unreadable version is refused the same way", async () => {
    installStub({ version: "no version here" });
    const c = capture();
    expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
    expect(c.err.join("\n")).toContain("Update OpenCode to use profiles");
    expect(stubRan()).toBe(false);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("a missing binary says so and how to retry, and leaves no tree", async () => {
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-empty-"));
    const c = capture();
    try {
      expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
    } finally {
      fs.rmSync(process.env.PATH, { recursive: true, force: true });
    }
    expect(c.err.join("\n")).toContain("OpenCode is not installed");
    expect(c.err.join("\n")).toContain("cast opencode profile add work");
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("a login that does not finish removes the tree it made and says how to run it again", async () => {
    installStub({ exit: 3 });
    const c = capture();
    expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
    expect(stubRan()).toBe(true);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(c.err.join("\n")).toContain("did not finish (exit 3)");
    expect(c.err.join("\n")).toContain("Nothing was kept");
    expect(c.err.join("\n")).toContain("cast opencode profile add work");
  });

  test("a profile that was already there is signed in again, and kept when that fails", async () => {
    installStub({ exit: 1 });
    profile("work");
    const c = capture();
    expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
    expect(c.err.join("\n")).not.toContain("Nothing was kept");
    fs.writeFileSync(path.join(stub, "exit"), "0");
    expect(await addOpencodeProfile("work", capture().io, noProcesses)).toBe(0);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
  });

  test("a version line after a warning that holds a version number is still read", async () => {
    installStub({ version: "warning: node 18.2.0 is deprecated\nopencode v2.5.1" });
    expect(await addOpencodeProfile("work", capture().io, noProcesses)).toBe(0);
    expect(stubRan()).toBe(true);
  });

  test("a profile dir that was there before is tightened to owner-only, and what is inside keeps its mode", async () => {
    installStub();
    profile("work");
    const { dir, data } = opencodeProfileDirs("work");
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(path.join(data, "opencode"), 0o750);
    expect(await addOpencodeProfile("work", capture().io, noProcesses)).toBe(0);
    expect(modeOf(dir)).toBe(0o700);
    expect(modeOf(path.join(data, "opencode"))).toBe(0o750);
    expect(modeOf(opencodeProfileDirs("work").config)).toBe(0o700);
  });

  test("two runs adding one id: the one whose login fails does not remove the tree the other finished", async () => {
    // The first login to start signs in slowly and writes its key file into the profile's data dir. The second
    // exits at once with a failure. Without an exclusive claim both runs think they made the tree, and the failure
    // removes it from under the slow one, whose write then has no directory to land in.
    fs.writeFileSync(path.join(stub, "opencode"), [
      "#!/bin/sh",
      'dir="$(dirname "$0")"',
      'if [ "$1" = "--version" ]; then echo "opencode v2.5.1"; exit 0; fi',
      'if mkdir "$dir/first" 2>/dev/null; then sleep 0.4; printf x > "$XDG_DATA_HOME/opencode/auth.bin" || exit 7; exit 0; fi',
      "exit 3",
      "",
    ].join("\n"), { mode: 0o755 });
    const slow = capture();
    const fast = capture();
    const first = addOpencodeProfile("work", slow.io, noProcesses);
    // The second starts once the first's login holds the slow role, so the run that claimed the tree is the slow one;
    // started together, either login could win the mkdir, and a claimed tree whose own login failed is removed.
    await pollUntil(() => fs.existsSync(path.join(stub, "first")), "the first login to start");
    const second = addOpencodeProfile("work", fast.io, noProcesses);
    expect([await first, await second]).toEqual([0, 1]);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
    expect(fast.err.join("\n")).not.toContain("Nothing was kept");
  });

  test("a bad id is refused before anything is made", async () => {
    installStub();
    for (const id of ["../x", "a/b", ".hidden", "has space", "", "Work"]) {
      const c = capture();
      expect(await addOpencodeProfile(id, c.io, noProcesses)).toBe(2);
      expect(c.err.join("\n")).toContain("not a valid profile id");
    }
    expect(fs.existsSync(opencodeProfilesRoot())).toBe(false);
    expect(stubRan()).toBe(false);
  });

  test("a symlinked profile dir is refused and left alone", async () => {
    installStub();
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-elsewhere-"));
    try {
      fs.mkdirSync(opencodeProfilesRoot(), { recursive: true });
      fs.symlinkSync(elsewhere, profileDir("work"));
      const c = capture();
      expect(await addOpencodeProfile("work", c.io, noProcesses)).toBe(1);
      expect(c.err.join("\n")).toContain("not a real directory");
      expect(fs.lstatSync(profileDir("work")).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(elsewhere)).toEqual([]);
      expect(stubRan()).toBe(false);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("no error line names a path of this machine", async () => {
    const lines: string[] = [];
    for (const setup of [() => installStub({ version: "1.0.0" }), () => installStub({ exit: 2 }), () => { process.env.PATH = "/nonexistent"; }]) {
      setup();
      const c = capture();
      await addOpencodeProfile("work", c.io, noProcesses);
      lines.push(...c.err);
    }
    expect(lines.length).toBe(3);
    for (const line of lines) for (const leak of [root, stub, os.homedir(), "opencode-profiles"]) expect(line).not.toContain(leak);
  });
});

describe("cast opencode profile list", () => {
  test("says how to add one when there are none", async () => {
    const c = capture();
    expect(await listOpencodeProfiles(c.io)).toBe(0);
    expect(c.out).toEqual(["No OpenCode profiles. Add one with: cast opencode profile add <id>"]);
  });

  test("lists the ids the daemon reports, with their model counts and nothing else", async () => {
    profile("go");
    fs.mkdirSync(path.join(profileDir("go"), "config", "opencode"), { recursive: true });
    fs.writeFileSync(path.join(profileDir("go"), "config", "opencode", "opencode.json"), JSON.stringify({ model: "p/a", small_model: "p/b", provider: { p: { options: { apiKey: fake("key") } } } }));
    profile("kimi");
    fs.mkdirSync(path.join(profileDir("kimi"), "config", "opencode"), { recursive: true });
    fs.writeFileSync(path.join(profileDir("kimi"), "config", "opencode", "opencode.json"), JSON.stringify({ model: "p/a" }));
    profile("bare");
    fs.mkdirSync(path.join(opencodeProfilesRoot(), "not-a-profile"), { recursive: true });
    const c = capture();
    expect(await listOpencodeProfiles(c.io)).toBe(0);
    expect(c.out).toEqual(["bare  0 models", "go  2 models", "kimi  1 model"]);
    expect(c.out.join("\n")).not.toContain("fake-");
    expect(c.out.join("\n")).not.toContain(root);
  });
});

posix("cast opencode profile remove", () => {
  test("asks first, and a no leaves the profile", async () => {
    profile("work");
    const c = capture(false);
    expect(await removeOpencodeProfile("work", {}, c.io, noProcesses)).toBe(1);
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain('"work"');
    expect(fs.existsSync(profileDir("work"))).toBe(true);
  });

  test("without a terminal and without --yes it refuses at once and says to pass --yes", async () => {
    profile("work");
    const c = capture(true, false);
    expect(await removeOpencodeProfile("work", {}, c.io, noProcesses)).toBe(1);
    expect(c.asked).toEqual([]);
    expect(c.err.join("\n")).toContain("Pass --yes");
    expect(fs.existsSync(profileDir("work"))).toBe(true);
    expect(await removeOpencodeProfile("work", { yes: true }, capture(false, false).io, noProcesses)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("the console asks only on a terminal", () => {
    const real = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    try {
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      expect(consoleIo().canAsk()).toBe(false);
      Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
      expect(consoleIo().canAsk()).toBe(true);
    } finally {
      if (real) Object.defineProperty(process.stdin, "isTTY", real);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  test("a yes removes it", async () => {
    profile("work");
    const c = capture(true);
    expect(await removeOpencodeProfile("work", {}, c.io, noProcesses)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(c.out.join("\n")).toContain('Removed profile "work"');
  });

  test("the sessions its store holds go on the removed list, so they are not resumed on the machine's login", async () => {
    profile("work");
    const db = new Database(path.join(profileDir("work"), "data", "opencode", "opencode.db"));
    db.run("CREATE TABLE session(id TEXT, time_updated INTEGER)");
    for (const [id, t] of [["ses_old", 1], ["ses_new", 2]] as const) db.run("INSERT INTO session VALUES(?,?)", [id, t]);
    db.close();
    expect(await removeOpencodeProfile("work", { yes: true }, capture().io, noProcesses)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(removedOpencodeProfileOfSession("ses_old")).toBe("work");
    expect(removedOpencodeProfileOfSession("ses_new")).toBe("work");
    expect(removedOpencodeProfileOfSession("ses_other")).toBeNull();
  });

  test("a store that cannot be read, or none, still lets it be removed, and the list stays as it was", async () => {
    profile("work");
    fs.writeFileSync(path.join(profileDir("work"), "data", "opencode", "opencode.db"), "not a database");
    const c = capture();
    expect(await removeOpencodeProfile("work", { yes: true }, c.io, noProcesses)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(c.err.join("\n")).toContain("Could not read");
    profile("empty");
    const e = capture();
    expect(await removeOpencodeProfile("empty", { yes: true }, e.io, noProcesses)).toBe(0);
    expect(e.err).toEqual([]);
  });

  test("--yes removes it without asking, and only that profile", async () => {
    profile("work");
    profile("other");
    const c = capture(false);
    expect(await removeOpencodeProfile("work", { yes: true }, c.io, noProcesses)).toBe(0);
    expect(c.asked).toEqual([]);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(fs.existsSync(profileDir("other"))).toBe(true);
  });

  test("a link inside the profile goes, what it points at stays", async () => {
    profile("work");
    const agents = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-agents-"));
    try {
      fs.writeFileSync(path.join(agents, "reviewer.md"), "agent");
      fs.mkdirSync(path.join(profileDir("work"), "config", "opencode"), { recursive: true });
      fs.symlinkSync(agents, path.join(profileDir("work"), "config", "opencode", "agents"));
      expect(await removeOpencodeProfile("work", { yes: true }, capture().io, noProcesses)).toBe(0);
      expect(fs.existsSync(profileDir("work"))).toBe(false);
      expect(fs.readFileSync(path.join(agents, "reviewer.md"), "utf8")).toBe("agent");
    } finally {
      fs.rmSync(agents, { recursive: true, force: true });
    }
  });

  test("a symlinked profile dir is refused, and its target stays", async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-elsewhere-"));
    try {
      fs.writeFileSync(path.join(elsewhere, "keep.txt"), "keep");
      fs.mkdirSync(opencodeProfilesRoot(), { recursive: true });
      fs.symlinkSync(elsewhere, profileDir("work"));
      const c = capture(true);
      expect(await removeOpencodeProfile("work", { yes: true }, c.io, noProcesses)).toBe(1);
      expect(c.err.join("\n")).toContain("not a real directory");
      expect(fs.lstatSync(profileDir("work")).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(elsewhere, "keep.txt"), "utf8")).toBe("keep");
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("a bad id never reaches the filesystem, and a missing profile is said so", async () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    for (const id of ["../outside", "..", ".", "a/b", ""]) {
      const c = capture(true);
      expect(await removeOpencodeProfile(id, { yes: true }, c.io, noProcesses)).toBe(2);
      expect(c.err.join("\n")).toContain("not a valid profile id");
    }
    expect(fs.existsSync(outside)).toBe(true);
    const c = capture(true);
    expect(await removeOpencodeProfile("nope", { yes: true }, c.io, noProcesses)).toBe(1);
    expect(c.err.join("\n")).toContain('No OpenCode profile "nope"');
  });
});

describe("a session live in a profile", () => {
  const dataOf = (id: string): string => opencodeProfileDirs(id).data;
  const proc = (pid: number, env: string[] | null, command = "opencode"): ProcessInfo => ({ pid, command, env });

  test("is an opencode process whose environment holds the profile's XDG_DATA_HOME", async () => {
    const read: ProcessReader = async () => [proc(11, ["PATH=/bin", `XDG_DATA_HOME=${dataOf("work")}`, "HOME=/h"])];
    expect(await liveSessionInProfile("work", read)).toBe(true);
    expect(await liveSessionInProfile("other", read)).toBe(false);
  });

  test("is not one with another profile's tree, the machine's own, a name that only begins the same, or an environment that cannot be read", async () => {
    const others: ProcessInfo[] = [
      proc(1, [`XDG_DATA_HOME=${dataOf("work2")}`]),
      proc(2, [`XDG_DATA_HOME=${dataOf("work")}/opencode`]),
      proc(3, ["XDG_DATA_HOME=/home/x/.local/share"]),
      proc(4, ["PATH=/bin", `NOT_XDG_DATA_HOME=${dataOf("work")}`]),
      proc(5, null),
    ];
    expect(await liveSessionInProfile("work", async () => others)).toBe(false);
  });

  test("a macOS ps line carries its environment after the command, matched on whole entries", async () => {
    const line = (tail: string): ProcessInfo => proc(7, [`/usr/local/bin/opencode -s ses_x PATH=/bin ${tail}`]);
    expect(await liveSessionInProfile("work", async () => [line(`XDG_DATA_HOME=${dataOf("work")} HOME=/h`)])).toBe(true);
    expect(await liveSessionInProfile("work", async () => [line(`HOME=/h XDG_DATA_HOME=${dataOf("work")}`)])).toBe(true);
    expect(await liveSessionInProfile("work", async () => [line(`XDG_DATA_HOME=${dataOf("work")}x HOME=/h`)])).toBe(false);
  });

  test("ps eww output is cut into opencode processes only, the interpreter form included, and `cast opencode ...` is not one", async () => {
    const work = dataOf("work");
    const ps = [
      `  101 /usr/local/bin/opencode --standalone PATH=/bin XDG_DATA_HOME=${work} HOME=/h`,
      `  102 node /usr/lib/opencode --standalone XDG_DATA_HOME=${work}`,
      `  103 cast opencode profile remove work XDG_DATA_HOME=${work}`,
      `  104 /bin/zsh -l XDG_DATA_HOME=${work}`,
      "",
    ].join("\n");
    const found = opencodeProcessesFromPs(ps);
    expect(found.map((p) => p.pid)).toEqual([101, 102]);
    expect(await liveSessionInProfile("work", async () => found)).toBe(true);
    expect(await liveSessionInProfile("other", async () => found)).toBe(false);
  });

  test("a probe that fails is unknown, not live and not clear, and does not throw", async () => {
    expect(await profileLiveness("work", async () => { throw new Error("ps is gone"); })).toBe("unknown");
    expect(await profileLiveness("work", async () => [])).toBe("not-live");
  });

  test("Windows has no probe: unknown, whatever else is on the machine", async () => {
    expect(await profileLiveness("work", undefined, "win32")).toBe("unknown");
    expect(await profileLiveness("work", undefined, "freebsd")).toBe("unknown");
  });

  test("the process asking is never the live one", async () => {
    expect(await liveSessionInProfile("work", async () => [proc(process.pid, [`XDG_DATA_HOME=${dataOf("work")}`])])).toBe(false);
  });

  const posixTest = process.platform === "win32" ? test.skip : test;
  const linux = process.platform === "linux" ? test : test.skip;
  linux("the default reader finds a real opencode process by its environment, and loses it when it ends", async () => {
    fs.mkdirSync(dataOf("work"), { recursive: true });
    // `sleep` started as `opencode`: a harmless process that holds the profile's environment, and runs no OpenCode.
    const child = spawn("bash", ["-c", "exec -a opencode sleep 30"], { env: { PATH: process.env.PATH, XDG_DATA_HOME: dataOf("work") }, stdio: "ignore" });
    try {
      for (let i = 0; i < 50 && !(await liveSessionInProfile("work")); i++) await new Promise((r) => setTimeout(r, 20));
      expect(await liveSessionInProfile("work")).toBe(true);
      expect(await liveSessionInProfile("other")).toBe(false);
    } finally {
      child.kill();
      await childDone(child);
    }
    expect(await liveSessionInProfile("work")).toBe(false);
  });

  posixTest("stops add and remove, before anything is changed", async () => {
    profile("work");
    installStub();
    const live: ProcessReader = async () => [proc(11, [`XDG_DATA_HOME=${dataOf("work")}`])];
    const removed = capture(true);
    expect(await removeOpencodeProfile("work", { yes: true }, removed.io, live)).toBe(1);
    expect(removed.err.join("\n")).toContain('A session is running in profile "work"');
    expect(fs.existsSync(profileDir("work"))).toBe(true);
    const added = capture(true);
    expect(await addOpencodeProfile("work", added.io, live)).toBe(1);
    expect(added.err.join("\n")).toContain('A session is running in profile "work"');
    expect(stubRan()).toBe(false);
  });

  const broken: ProcessReader = async () => { throw new Error("ps timed out"); };

  posixTest("remove refuses when the probe itself fails, says to retry or pass --force, and deletes nothing", async () => {
    profile("work");
    const c = capture(true);
    expect(await removeOpencodeProfile("work", { yes: true }, c.io, broken)).toBe(1);
    expect(c.err.join("\n")).toContain("Retry");
    expect(c.err.join("\n")).toContain("--force");
    expect(fs.existsSync(profileDir("work"))).toBe(true);
  });

  posixTest("remove --force goes ahead when the probe fails, but never over a live session", async () => {
    profile("work");
    expect(await removeOpencodeProfile("work", { yes: true, force: true }, capture(true).io, broken)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    profile("work");
    const live: ProcessReader = async () => [proc(11, [`XDG_DATA_HOME=${dataOf("work")}`])];
    const c = capture(true);
    expect(await removeOpencodeProfile("work", { yes: true, force: true }, c.io, live)).toBe(1);
    expect(c.err.join("\n")).toContain("A session is running");
    expect(fs.existsSync(profileDir("work"))).toBe(true);
  });

  posixTest("on Windows remove cannot know, so it refuses without --force and says so", async () => {
    profile("work");
    const c = capture(true);
    expect(await removeOpencodeProfile("work", { yes: true }, c.io, undefined, "win32")).toBe(1);
    expect(c.err.join("\n")).toContain("cannot check");
    expect(c.err.join("\n")).toContain("--force");
    expect(fs.existsSync(profileDir("work"))).toBe(true);
    expect(await removeOpencodeProfile("work", { yes: true, force: true }, capture(true).io, undefined, "win32")).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  posixTest("add on an unknown probe warns and goes on", async () => {
    installStub();
    const c = capture(true);
    expect(await addOpencodeProfile("work", c.io, broken)).toBe(0);
    expect(c.err.join("\n")).toContain("Could not check whether a session is running");
    expect(stubRan()).toBe(true);
  });

  posixTest("remove also deletes the env file the launch sources, and only that profile's", async () => {
    profile("work");
    profile("other");
    const dir = path.join(root);
    fs.writeFileSync(path.join(dir, "opencode-profile-work.sh"), "export X=1\n");
    fs.writeFileSync(path.join(dir, "opencode-profile-other.sh"), "export X=1\n");
    expect(await removeOpencodeProfile("work", { yes: true }, capture(false).io, async () => [])).toBe(0);
    expect(fs.existsSync(path.join(dir, "opencode-profile-work.sh"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "opencode-profile-other.sh"))).toBe(true);
    // A profile that never launched has no file: removing it is no error.
    expect(await removeOpencodeProfile("other", { yes: true }, capture(false).io, async () => [])).toBe(0);
    expect(fs.existsSync(path.join(dir, "opencode-profile-other.sh"))).toBe(false);
  });
});

describe("the command is loaded on demand", () => {
  const here = (name: string): string => fs.readFileSync(path.join(import.meta.dir, name), "utf8");

  test("it is a command group, imported dynamically, and index.ts never imports it", () => {
    expect(groupForToken("opencode")?.description).toContain("cast opencode profile add");
    expect(here("commandGroups.ts")).toMatch(/token: "opencode"[^\n]*load: \(\) => import\("\.\/opencodeProfileCli\.js"\)/);
    for (const file of ["index.ts", "commandGroups.ts", "commandGroupActivation.ts", "daemon.ts"]) {
      expect(here(file)).not.toMatch(/^import [^\n]*opencodeProfile(Cli|Env)/m);
    }
    expect(here("index.ts")).not.toContain("opencodeProfileCli");
  });

  test("it registers add, list and remove under cast opencode profile", () => {
    const program = new Command();
    registerOpencodeCommand(program);
    const opencode = program.commands.find((c) => c.name() === "opencode")!;
    const profile = opencode.commands.find((c) => c.name() === "profile")!;
    expect(profile.commands.map((c) => c.name())).toEqual(["add", "list", "remove"]);
    expect(profile.commands[2].options.map((o) => o.long)).toEqual(["--yes", "--force"]);
    expect(profile.commands[2].description()).toContain("Windows");
    expect(groupForToken("opencode")?.description).toContain("remove <id> [--yes] [--force]");
  });

  test("the module starts a process only through proc.ts", () => {
    expect(here("opencodeProfileCli.ts")).not.toMatch(/from "(node:)?child_process"/);
    expect(here("opencodeProfileEnv.ts")).not.toMatch(/child_process|proc\.js/);
  });
});
