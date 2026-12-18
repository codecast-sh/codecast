import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Command } from "commander";
import { groupForToken } from "./commandGroupLookup.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";
import { opencodeProfileDirs, opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import {
  addOpencodeProfile,
  consoleIo,
  listOpencodeProfiles,
  liveSessionInProfile,
  opencodeMajorVersion,
  registerOpencodeCommand,
  removeOpencodeProfile,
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
    expect(await addOpencodeProfile("work", c.io)).toBe(0);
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
    expect(await addOpencodeProfile("work", capture().io)).toBe(0);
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
    expect(await addOpencodeProfile("work", c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("update OpenCode to use profiles");
    expect(c.err.join("\n")).toContain("cast opencode profile add work");
    expect(stubRan()).toBe(false);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("an unreadable version is refused the same way", async () => {
    installStub({ version: "no version here" });
    const c = capture();
    expect(await addOpencodeProfile("work", c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("Update OpenCode to use profiles");
    expect(stubRan()).toBe(false);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
  });

  test("a missing binary says so and how to retry, and leaves no tree", async () => {
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-empty-"));
    const c = capture();
    try {
      expect(await addOpencodeProfile("work", c.io)).toBe(1);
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
    expect(await addOpencodeProfile("work", c.io)).toBe(1);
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
    expect(await addOpencodeProfile("work", c.io)).toBe(1);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
    expect(c.err.join("\n")).not.toContain("Nothing was kept");
    fs.writeFileSync(path.join(stub, "exit"), "0");
    expect(await addOpencodeProfile("work", capture().io)).toBe(0);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
  });

  test("a version line after a warning that holds a version number is still read", async () => {
    installStub({ version: "warning: node 18.2.0 is deprecated\nopencode v2.5.1" });
    expect(await addOpencodeProfile("work", capture().io)).toBe(0);
    expect(stubRan()).toBe(true);
  });

  test("a profile dir that was there before is tightened to owner-only, and what is inside keeps its mode", async () => {
    installStub();
    profile("work");
    const { dir, data } = opencodeProfileDirs("work");
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(path.join(data, "opencode"), 0o750);
    expect(await addOpencodeProfile("work", capture().io)).toBe(0);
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
    const first = addOpencodeProfile("work", slow.io);
    const second = addOpencodeProfile("work", fast.io);
    expect([await first, await second]).toEqual([0, 1]);
    expect(fs.readFileSync(path.join(profileDir("work"), "data/opencode/auth.bin"), "utf8")).toBe("x");
    expect(fast.err.join("\n")).not.toContain("Nothing was kept");
  });

  test("a bad id is refused before anything is made", async () => {
    installStub();
    for (const id of ["../x", "a/b", ".hidden", "has space", "", "Work"]) {
      const c = capture();
      expect(await addOpencodeProfile(id, c.io)).toBe(2);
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
      expect(await addOpencodeProfile("work", c.io)).toBe(1);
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
      await addOpencodeProfile("work", c.io);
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
    expect(await removeOpencodeProfile("work", {}, c.io)).toBe(1);
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toContain('"work"');
    expect(fs.existsSync(profileDir("work"))).toBe(true);
  });

  test("without a terminal and without --yes it refuses at once and says to pass --yes", async () => {
    profile("work");
    const c = capture(true, false);
    expect(await removeOpencodeProfile("work", {}, c.io)).toBe(1);
    expect(c.asked).toEqual([]);
    expect(c.err.join("\n")).toContain("Pass --yes");
    expect(fs.existsSync(profileDir("work"))).toBe(true);
    expect(await removeOpencodeProfile("work", { yes: true }, capture(false, false).io)).toBe(0);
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
    expect(await removeOpencodeProfile("work", {}, c.io)).toBe(0);
    expect(fs.existsSync(profileDir("work"))).toBe(false);
    expect(c.out.join("\n")).toContain('Removed profile "work"');
  });

  test("--yes removes it without asking, and only that profile", async () => {
    profile("work");
    profile("other");
    const c = capture(false);
    expect(await removeOpencodeProfile("work", { yes: true }, c.io)).toBe(0);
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
      expect(await removeOpencodeProfile("work", { yes: true }, capture().io)).toBe(0);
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
      expect(await removeOpencodeProfile("work", { yes: true }, c.io)).toBe(1);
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
      expect(await removeOpencodeProfile(id, { yes: true }, c.io)).toBe(2);
      expect(c.err.join("\n")).toContain("not a valid profile id");
    }
    expect(fs.existsSync(outside)).toBe(true);
    const c = capture(true);
    expect(await removeOpencodeProfile("nope", { yes: true }, c.io)).toBe(1);
    expect(c.err.join("\n")).toContain('No OpenCode profile "nope"');
  });
});

describe("the seam for the launch PR", () => {
  test("no session can be live in a profile until launches exist", async () => {
    expect(await liveSessionInProfile("work")).toBe(false);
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
    expect(profile.commands[2].options.map((o) => o.long)).toEqual(["--yes"]);
  });

  test("the module starts a process only through proc.ts", () => {
    expect(here("opencodeProfileCli.ts")).not.toMatch(/from "(node:)?child_process"/);
    expect(here("opencodeProfileEnv.ts")).not.toMatch(/child_process|proc\.js/);
  });
});
