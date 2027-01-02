// A project's leave-out list: what a copy holds, and that every way a setup file reaches another tree keeps to it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { copyFiles } from "./copy.js";
import { leaveOutLine, leftOutNames, setupPathsStay, withoutNames } from "./leftOut.js";
import { resolveManifest } from "./resolver.js";
import { createTurnSnapshot, snapshotToPush } from "../treeSnapshot.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import { readSyncScope } from "../cloud/syncScope.js";
import { runSide, type SnapshotResult } from "../cloud/syncSide.js";
import { fillSyncCopy } from "../cloud/liveSync.js";
import { syncCopies } from "../workflow/landCopies.js";
import { runExcludes } from "../run/client.js";
import { copyGitignoredFiles, type RemoteHost } from "../remote/session-move.js";
import { createWipSnapshotStrict, snapshotTreeShell } from "../wipSnapshot.js";

const trim = (text: string, names = ["PAY_KEY"], rel = ".env") => withoutNames(rel, Buffer.from(text), names);
const NOTE = "# Left out of this copy by the project's setup: PAY_KEY. Ask for one by name with cast vault request.\n";

describe("a trimmed copy", () => {
  test("drops the setting, keeps every other byte and names it without its value", () => {
    const r = trim("# app\nPORT=3000\r\nPAY_KEY=value-one\nPAY_KEY_ID=7\nMY_PAY_KEY=8\n");
    expect(r.bytes!.toString()).toBe(`${NOTE}# app\nPORT=3000\r\nPAY_KEY_ID=7\nMY_PAY_KEY=8\n`);
    expect(r.left).toEqual(["PAY_KEY"]);
  });

  test("the same buffer comes back when no listed name is set in the file", () => {
    for (const text of ["", "PORT=3000", "PAY_KEY_ID=7\n"]) {
      const bytes = Buffer.from(text);
      const r = withoutNames(".env", bytes, ["PAY_KEY", "NOT_THERE"]);
      expect(r.bytes).toBe(bytes);
      expect(r.left).toEqual([]);
    }
  });

  test("a value goes whole, however it is written", () => {
    for (const setting of [
      "export PAY_KEY=value-one", "  PAY_KEY = value-one", "# PAY_KEY=value-one", "PAY_KEY='value-one'", 'PAY_KEY="one\\"\nvalue-one\nend"',
      "PAY_KEY='-----BEGIN\nvalue-one\n-----END'", "PAY_KEY=part\\\nvalue-one", "PAY_KEY: value-one", "PAY_KEY: |\n  value-one\n  more", "PAY_KEY:\n  value-one",
      "PAY_KEY:\n- value-one\n# and\n-\n  two", "PAY_KEY: &a # two\n\n- value-one", "PAY_KEY: part\n  value-one\n\n  more", "PAY_KEY: |\n  part\n# note\n  value-one", "# PAY_KEY: |\n#   value-one", "#PAY_KEY:\n#- value-one",
      "PAY_KEY=$(cat f) # don't", 'PAY_KEY="a(b" # (', "PAY_KEY='it''s'",
      "PAY_KEY=first\nPAY_KEY=value-one",
    ]) {
      const text = trim(`A=1\n${setting}\nB=2\n`).bytes!.toString();
      expect(text).toBe(`${NOTE}A=1\nB=2\n`);
    }
  });

  test("a setting in a list or beside others on an export line goes alone", () => {
    for (const [from, to] of [
      ["env:\n  - PAY_KEY=value-one\n  - PORT=1\n", "env:\n  - PORT=1\n"],
      ['env:\n  - "PAY_KEY=value-one"\n  - PORT=1\n', "env:\n  - PORT=1\n"],
      ["env:\n  - PAY_KEY=part\n      value-one\n  - PORT=1\n", "env:\n  - PORT=1\n"],
      ["export A=1 PAY_KEY=value-one\nB=2\n", "export A=1\nB=2\n"],
      ["export PAY_KEY='value one' A=\"x y\"\r\nB=2\n", 'export A="x y"\r\nB=2\n'],
      ["set PAY_KEY=value one\nB=2\n", "B=2\n"],
    ]) expect(trim(from!)).toEqual({ bytes: Buffer.from(NOTE + to), left: ["PAY_KEY"] });
  });

  test("a file that sets a listed name in any other way is held back whole, by line, without the name or the value", () => {
    for (const line of [
      '{ PAY_KEY: "value-one", B: 2 }', "url = https://x.test/?PAY_KEY=value-one", "url = https://x.test/?q=PAY_KEY%3Dvalue-one", "A=1 PAY_KEY=value-one run", "run --env PAY_KEY=value-one",
      "- PAY_KEY: value-one", '- { name: PAY_KEY, value: value-one }', "- name: PAY_KEY\n  value: value-one", 'process.env.PAY_KEY = "value-one"', 'process.env["PAY_KEY"] = "value-one"', "ENV PAY_KEY value-one", "setenv PAY_KEY value-one",
      "set -gx PAY_KEY value-one", "cc -DPAY_KEY=value-one", "export A=$(id) PAY_KEY=value-one", 'cfg = "{\\"PAY_KEY\\": \\"value-one\\"}"', "MY_URL=${PAY_KEY:-value-one}",
    ]) expect({ line, ...trim(`A=1\n${line}\nB=2\n`) }).toEqual({ line, bytes: null, left: ["PAY_KEY"], held: "line 2 has a name on the leave-out list where its value cannot be taken out safely" });
    expect(trim('{"args": ["run", "PAY_KEY=value-one"]}', ["PAY_KEY"], "a.json").bytes).toBeNull();
    // Taken out of one place and stuck in another: the line is the one in the person's file.
    expect(trim("PAY_KEY=value-one\nB=2\nrun --env PAY_KEY=value-one\n").held).toStartWith("line 3 ");
  });

  // One rule for every spelling, also one nobody thought of: the value is in no copy, or the file is copied nowhere.
  test.each([
    "PAY_KEY=$(cat <<X\nvalue-one\nX\n)", 'PAY_KEY="$(cat <<X\nvalue-one\nX\n)"', "PAY_KEY=$(\n  echo value-one\n)", "PAY_KEY=`\nvalue-one\n`", "PAY_KEY=(\nvalue-one\n)", "PAY_KEY = [\n\"value-one\"\n]", "PAY_KEY: {\nvalue-one\n}",
    'PAY_KEY = """\nvalue-one\n"""', 'PAY_KEY="never closed\nvalue-one', "PAY_KEY = part\n  value-one", 'PAY_KEY = "part" +\n"value-one"', "export PAY_KEY=\"part\nvalue-one\"", "PAY_KEY:\n- value-one", "PAY_KEY:\n\n- a\n# b\n- value-one",
    "PAY_KEY+=value-one", "PAY_KEY?=value-one", "PAY_KEY:=value-one", "<PAY_KEY>value-one</PAY_KEY>", "<key>PAY_KEY</key><string>value-one</string>", '<add key="PAY_KEY" value="value-one"/>', "[PAY_KEY]\nvalue=value-one", "- value: value-one\n  name: PAY_KEY",
    "- name: PAY_KEY\n  value: value-one", 'SetEnvironmentVariable("PAY_KEY", "value-one")', 'os.environ.setdefault("PAY_KEY", "value-one")', '["PAY_KEY","value-one"]', "run --env PAY_KEY value-one", "run -ePAY_KEY=value-one", "PAY_KEY value-one", "read PAY_KEY <<< value-one",
    "printf -v PAY_KEY value-one", "$env:PAY_KEY = 'value-one'", "$PAY_KEY = 'value-one'", '[ "$PAY_KEY" = "value-one" ]', "MY_URL=${PAY_KEY:-value-one}", "MY_URL=${PAY_KEY-value-one}", 'const PAY_KEY =\n"value-one"', "define PAY_KEY\nvalue-one\nendef",
    "? PAY_KEY\n: value-one", "A=1\\nPAY_KEY=value-one", "q=1%26PAY_KEY=value-one", "# PAY_KEY is 'value-one'", "// PAY_KEY = value-one", "; PAY_KEY = value-one", "A=1\rPAY_KEY=value-one\rB=2", "PAY_KEY=value-one\rB=2", "- PAY_KEY=part\n\n    value-one", "# - PAY_KEY=part\n#     value-one",
    "PAY_KEY=part ^\nvalue-one", "PAY_KEY: 'it''s\nvalue-one'", "set -gx PAY_KEY value-one", "PAY_KEY() { echo value-one; }", "alias x='PAY_KEY=value-one y'", "PAY_KEY.default=value-one",
    // Goes on at the same indentation.
    "PAY_KEY=-----BEGIN PRIVATE KEY-----\nvalue-one\n-----END PRIVATE KEY-----", "export PAY_KEY=-----BEGIN PRIVATE KEY-----\nvalue-one\n-----END PRIVATE KEY-----", "PAY_KEY=-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nvalue-one",
    "PAY_KEY=TUlJRXZRSUJB\nvalue-one\nQUJD", "PAY_KEY=TUlJRXZRSUJB\n+/value-one==", "PAY_KEY=part\nvalue-one", 'PAY_KEY="a"\n"value-one"', "PAY_KEY: abc\nvalue-one", "PAY_KEY=abc\n\nvalue-one", "- PAY_KEY=abc\nvalue-one", "PAY_KEY=\n# note\nvalue-one", "PAY_KEY=\n[\"value-one\"]", "# PAY_KEY=abc\n# value-one", "PAY_KEY=abc\n#value-one", "PAY_KEY: abc\n# value-one", "# PAY_KEY=abc\nvalue-one", "export A=1 PAY_KEY=abc\nvalue-one",
    "# PAY_KEY value-one", "# PAY_KEY is value-one", "# value-one is PAY_KEY", "# PAY_KEY (value-one)", "# PAY_KEY -> value-one", "// PAY_KEY value-one", "# PAY_KEY is\n# value-one", "# the PAY_KEY:\nvalue-one", "PORT=1 # PAY_KEY value-one", "X=$PAY_KEY # value-one",
    '[ "value-one" = "$PAY_KEY" ]', "if (value-one === ${PAY_KEY}) {", "value-one === ${PAY_KEY}", "value-one==$PAY_KEY", 'case "$PAY_KEY" in value-one) ;; esac', 'case "$PAY_KEY" in\nvalue-one) ;;\nesac', "test value-one != $PAY_KEY", 'X="value-one = $PAY_KEY"', "X=$PAY_KEY value-one", "login value-one $PAY_KEY",
    "x: &k value-one\nPAY_KEY: *k", "x: &k value-one\nPAY_KEY:\n  - *k", "x: &k value-one\nPAY_KEY: [*k]", '{"PAY\\u005fKEY": "value-one"}', '{ a: 1, "PAY\\u005fKEY": "value-one" }', '"PAY\\x5fKEY": value-one', '{"a": "{\\"PAY\\\\u005fKEY\\": \\"value-one\\"}"}', '{"a": ["PAY_KEY", "value-one"]}', '{"a": ["$PAY_KEY", "value-one"]}',
    "export PAY_KEY value-one", "export PAY_KEY=part value-one", "PAY_KEY=\nvalue-one", "PAY_KEY:\nvalue-one", "PAY_KEY=\n- value-one", "# PAY_KEY\nvalue-one", "# PAY_KEY:\n\nvalue-one",
  ])("no copy has the value of %j", (setting) => {
    for (const rel of [".env", "app.yml", "app.json", "app.ts"]) for (const text of [setting, `A=1\n${setting}\nB=2\n`, `x:\n  y: 1\n${setting.replace(/^/gm, "  ")}\n  z: 2\n`, setting.replace(/\n/g, "\r\n")]) {
      const { bytes, left, held } = trim(text, ["PAY_KEY"], rel);
      expect(bytes?.toString() ?? "").not.toContain("value-one");
      expect(left).toEqual(["PAY_KEY"]);
      expect(held ?? "").not.toMatch(/PAY_KEY|value-one/);
    }
  });

  test.each([
    ["a shell profile", "#!/bin/bash\nset -euo pipefail\nexport AUTH=$PAY_KEY\nif [ -z \"$AUTH\" ]; then echo missing; fi\n"],
    ["a direnv file", 'use node\nPATH_add bin\ndotenv_if_exists .env.local\nexport API_AUTH="Bearer ${PAY_KEY}"\n'],
    ["an env file", "NODE_ENV=development\nPORT=3000\nDATABASE_URL=postgres://localhost:5432/app\nPAY_URL=https://x.test/?k=${PAY_KEY}&v=2\nPAY_KEY_ID=7\n"],
    ["a compose file", 'services:\n  web:\n    image: node:22\n    environment:\n      - STRIPE=${PAY_KEY}\n      - PORT=3000\n      AUTH: "$PAY_KEY"\n'],
    ["a Dockerfile", "FROM node:22\nENV PORT=3000\nENV AUTH=$PAY_KEY\nCMD run\n"],
    ["a Makefile", ".PHONY: dev\nPORT ?= 3000\nAUTH := ${PAY_KEY}\ndev:\n\tpay listen --port $(PORT)\n"],
    ["a TOML file", '[env]\nPORT = "3000"\n[pay]\nkey = "${PAY_KEY}"\n'],
    ["an npmrc", "registry=https://registry.npmjs.org/\n//npm.x.test/:_authToken=${PAY_KEY}\n"],
    ["a JSON file", '{\n  "env": { "PORT": "3000", "AUTH": "Bearer ${PAY_KEY}" },\n  "PAY_KEY_ID": 7\n}\n'],
    ["a package file", '{"scripts":{"dev":"run --key $PAY_KEY"}}'],
    ["an ini file", "; local\n[app]\nport = 3000\nauth = $PAY_KEY\n"],
    ["a script", "export const port = 3000;\nconst url = `https://x.test/${port}?k=${PAY_KEY}`;\n"],
    ["a properties file", "server.port=3000\npay.key=${PAY_KEY}\n"],
    ["a YAML file", "headers:\n  Authorization: Bearer ${PAY_KEY}\n"],
  ])("%s that only refers to a listed name goes as it is", (_what, text) => {
    const bytes = Buffer.from(text);
    expect(withoutNames("setup", bytes, ["PAY_KEY"])).toEqual({ bytes, left: [] });
  });

  test.each([
    ["a mention in a comment", "A=1\n# PAY_KEY comes from the vault,\n# see the docs\n# B=1\nB=2\n", "A=1\n# B=1\nB=2\n"],
    ["a value with an empty setting, a section or a comment below it", "PAY_KEY=value-one\nEMPTY_ONE=\n[app]\nPAY_KEY=value-one\nDEBUG=\nPAY_KEY=value-one\n[more]\nPAY_KEY=value-one\n# Starts it\nrun\n", "EMPTY_ONE=\n[app]\nDEBUG=\n[more]\n# Starts it\nrun\n"],
    ["an example with words below it", "# PAY_KEY=abc\n# Get it from the dashboard\nB=2\n", "B=2\n"],
    ["a list with a plain entry below it", "- PAY_KEY=value-one\n- OTHER\n", "- OTHER\n"],
  ])("%s: the rest of the file goes", (_what, from, to) => {
    expect(trim(from)).toEqual({ bytes: Buffer.from(NOTE + to), left: ["PAY_KEY"] });
  });

  test("the note stands below the line that names the interpreter, once", () => {
    const once = trim("#!/bin/sh\nexport PAY_KEY=value-one\nMAIL_KEY=b\n").bytes!;
    expect(once.toString()).toBe(`#!/bin/sh\n${NOTE}MAIL_KEY=b\n`);
    expect(trim(once.toString(), ["PAY_KEY", "MAIL_KEY"]).bytes!.toString()).toBe(`#!/bin/sh\n${NOTE.replace("PAY_KEY.", "PAY_KEY, MAIL_KEY.")}`);
  });

  test("a reference in a command holds the file, since a value may stand beside it", () => {
    for (const line of ['if [ -z "$PAY_KEY" ]; then echo missing; fi', "run --key $PAY_KEY"]) expect(trim(`A=1\n${line}\n`)).toMatchObject({ bytes: null, left: ["PAY_KEY"] });
  });

  test("a file that is not UTF-8 is held back too, and a byte order mark stays first", () => {
    const latin = Buffer.from("PAY_KEY=value-one\nNAME=caf\xe9\n", "latin1");
    expect(withoutNames(".env", latin, ["PAY_KEY"])).toMatchObject({ bytes: null, left: ["PAY_KEY"] });
    expect(withoutNames(".env", latin, ["OTHER"]).bytes).toBe(latin);
    expect(trim("\uFEFFA=1\nPAY_KEY=value-one\n").bytes!.toString()).toBe(`\uFEFF${NOTE}A=1\n`);
  });

  test("a file that is not plain text is held back when it has a listed name", () => {
    const wide = Buffer.from("\uFEFFPAY_KEY=value-one\r\n", "utf16le");
    for (const bytes of [wide, Buffer.from(wide).swap16(), Buffer.from("\0PAY_KEY=value-one")]) expect(withoutNames(".env", bytes, ["PAY_KEY"])).toMatchObject({ bytes: null, left: ["PAY_KEY"] });
    const other = Buffer.from("PORT=1\n", "utf16le");
    expect(withoutNames(".env", other, ["PAY_KEY"]).bytes).toBe(other);
  });

  test("a copy of a copy keeps one note with everything left out so far", () => {
    const once = trim("PAY_KEY=a\nMAIL_KEY=b\nC=3\n").bytes!;
    expect(withoutNames(".env", once, ["PAY_KEY"]).bytes).toBe(once);
    expect(withoutNames(".env", once, ["PAY_KEY", "MAIL_KEY"]).bytes!.toString()).toBe(NOTE.replace("PAY_KEY.", "PAY_KEY, MAIL_KEY.") + "C=3\n");
  });

  test("JSON stays JSON", () => {
    const r = trim('{\n  "env": {\n    "PAY_KEY": "value-one",\n    "PORT": "3000"\n  }\n}\n', ["PAY_KEY"], "settings.json");
    expect(r.bytes!.toString()).toBe('{\n  "env": {\n    "PORT": "3000"\n  }\n}\n');
    expect(r.left).toEqual(["PAY_KEY"]);
  });
});

describe("every way to another tree", () => {
  let dir = "", repo = "", home = "";
  let env: NodeJS.ProcessEnv;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf-8" }).trim();
  const write = (rel: string, text: string, root = repo) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  const SECRET = "value-one";
  const SETUP = `PAY_KEY=${SECRET}\nPORT=3000\n`;
  const list = (text: string) => write(".codecast/leave-out", text);
  const files = (root: string): string => fs.readdirSync(root, { recursive: true, encoding: "utf-8", withFileTypes: true })
    .filter((e) => e.isFile() && !`${e.parentPath}/`.includes("/.git/")).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8")).join("\n");

  beforeEach(() => {
    env = { ...process.env };
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "left-out-")));
    repo = path.join(dir, "repo"); home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(repo);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), CODECAST_CONFIG_DIR: path.join(home, ".codecast") });
    git(repo, "init", "-q", "-b", "main");
    write(".codecast/workspace.toml", '[setup]\ncopy = [".env", "config/dev.settings", "keys"]\n');
    list("# Takes effect from cast 9.9.9\nPAY_KEY  # in the vault\r\n\nNOT_THERE\n");
    write("a.txt", "one\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
    // Not ignored, so a snapshot sees them; an ignored one reaches fewer ways.
    write(".env", SETUP); write("config/dev.settings", SETUP); write("keys/pay.txt", SETUP);
    fs.symlinkSync(path.join(repo, ".env"), path.join(repo, "keys/link.txt"));
    fs.chmodSync(path.join(repo, ".env"), 0o600);
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a new worktree, file and folder alike, links followed, permissions kept", () => {
    const to = path.join(dir, "tree");
    copyFiles(resolveManifest(repo), repo, to, { log: () => {} });
    expect(files(to)).not.toContain(SECRET);
    for (const rel of [".env", "config/dev.settings", "keys/pay.txt", "keys/link.txt"]) expect(fs.readFileSync(path.join(to, rel), "utf8")).toBe(`${NOTE}PORT=3000\n`);
    expect(fs.lstatSync(path.join(to, "keys/link.txt")).isSymbolicLink()).toBe(false);
    expect(fs.statSync(path.join(to, ".env")).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(repo, ".env"), "utf8")).toBe(SETUP);
  });

  test("the fallback worktree", async () => {
    const made = await createWorktreeLegacy(repo, "plain", () => {});
    expect(made).toHaveProperty("worktreePath");
    const to = (made as { worktreePath: string }).worktreePath;
    expect(fs.readFileSync(path.join(to, ".env"), "utf8")).toBe(`${NOTE}PORT=3000\n`);
  });

  test("a file it cannot be taken out of is copied nowhere, and each way says which and why", async () => {
    write("config/dev.settings", `run --env PAY_KEY=${SECRET}\n`);
    const why = "config/dev.settings is not copied: line 1 has a name on the leave-out list where its value cannot be taken out safely";
    const to = path.join(dir, "tree"), said: string[] = [];
    const manifest = resolveManifest(repo);
    expect(copyFiles(manifest, repo, to, { log: (m) => said.push(m) }).held.map((h) => h.message)).toEqual([why]);
    expect(said).toEqual([why]);
    expect(files(to)).not.toContain(SECRET);
    expect(fs.existsSync(path.join(to, "config/dev.settings"))).toBe(false);
    expect(fs.existsSync(path.join(to, "keys/pay.txt"))).toBe(true);
    expect(leaveOutLine(repo, to, manifest.setup.copy)).toBe(`leave-out list: applied, 1 entry left out of the setup files; ${why}`);

    write(".wt-setup-files", ".env\nconfig\n");
    const legacy: string[] = [];
    const made = (await createWorktreeLegacy(repo, "plain", (m) => legacy.push(m))) as { worktreePath: string };
    expect(legacy.join("\n")).toContain(why);
    expect(fs.existsSync(path.join(made.worktreePath, ".env"))).toBe(true);
    expect(fs.existsSync(path.join(made.worktreePath, "config/dev.settings"))).toBe(false);

    fs.rmSync(path.join(repo, "keys/link.txt"));
    const sent: string[] = [], warned: string[] = [];
    const host = { user: "cast", address: "198.51.100.7", keyPath: "/dev/null", remoteBaseDir: "/home/cast" } as RemoteHost;
    const copied = copyGitignoredFiles(host, repo, "/home/cast/repo", { rsync: (a) => sent.push(fs.readFileSync(a[a.length - 2]!, "utf8")), mkdirRemote: () => {}, onWarn: (m) => warned.push(m) });
    expect(copied.sort()).toEqual([".env", "keys/pay.txt"]);
    expect(sent.join("\n")).not.toContain(SECRET);
    expect(warned).toEqual([why]);
  });

  test("a snapshot that may be pushed leaves every setup file out, also one an earlier snapshot holds", async () => {
    const held = (sha: string) => git(repo, "ls-tree", "-r", "--name-only", sha).split("\n");
    const tracked = [".codecast/leave-out", ".codecast/workspace.toml", "a.txt"];
    fs.renameSync(path.join(repo, ".codecast/leave-out"), path.join(dir, "list"));
    fs.rmSync(path.join(repo, "keys/link.txt"));
    const before = (await createTurnSnapshot(repo))!;
    expect(held(before.sha)).toContain("config/dev.settings");
    fs.renameSync(path.join(dir, "list"), path.join(repo, ".codecast/leave-out"));
    write("b.txt", "two\n");
    const after = (await createTurnSnapshot(repo))!;
    expect(held(after.sha)).toEqual([...tracked, "b.txt"]);
    const pushed = (await snapshotToPush(repo, after))!;
    expect(held(pushed.sha)).toEqual([...tracked, "b.txt"]);
    expect(git(repo, "log", "--format=%H", pushed.sha)).not.toContain(before.sha);
    // One git tracks is git's to carry, and a list that cannot be read still counts as one.
    git(repo, "add", "config/dev.settings"); git(repo, "commit", "-qm", "tracked");
    list("PAY KEY\n");
    expect(held((await createTurnSnapshot(repo))!.sha)).toEqual([...tracked, "b.txt", "config/dev.settings"]);
  });

  test("a move sends its setup files trimmed and leaves them out of its snapshot", async () => {
    fs.rmSync(path.join(repo, "keys/link.txt")); // a move refuses a folder with a link in it
    const sent: string[] = [];
    const host = { user: "cast", address: "198.51.100.7", keyPath: "/dev/null", remoteBaseDir: "/home/cast" } as RemoteHost;
    const copied = copyGitignoredFiles(host, repo, "/home/cast/repo", { rsync: (a) => sent.push(fs.readFileSync(a[a.length - 2]!, "utf8")), mkdirRemote: () => {}, onWarn: () => {} });
    expect(copied).toContain(".env");
    expect(sent.length).toBe(copied.length);
    expect(sent.join("\n")).not.toContain(SECRET);
    const exclude = runExcludes(repo);
    const snap = await createWipSnapshotStrict(repo, { exclude });
    expect(git(repo, "ls-tree", "-r", "--name-only", snap!.sha).split("\n")).toEqual([".codecast/leave-out", ".codecast/workspace.toml", "a.txt"]);
    // The same on a host, where a trimmed copy must not go home over the whole file.
    const tree = execFileSync("sh", ["-c", snapshotTreeShell(path.join(dir, "index"), exclude)], { cwd: repo, encoding: "utf-8" }).trim().split("\n").at(-1)!;
    expect(git(repo, "ls-tree", "-r", "--name-only", tree).split("\n")).toEqual([".codecast/leave-out", ".codecast/workspace.toml", "a.txt"]);
  });

  test("a setup file git tracks goes with its commit and edits; the untracked ones beside it stay", async () => {
    write("keys/shared.txt", "one\n");
    git(repo, "add", "-f", "keys/shared.txt"); git(repo, "commit", "-qm", "tracked");
    write("keys/shared.txt", "two\n");
    const snap = await createWipSnapshotStrict(repo, { exclude: runExcludes(repo) });
    expect(git(repo, "show", `${snap!.sha}:keys/shared.txt`)).toBe("two");
    expect(git(repo, "ls-tree", "-r", "--name-only", snap!.sha)).not.toContain("keys/pay.txt");
  });

  test("a plain folder's setup files are held back from the whole copy", () => {
    fs.rmSync(path.join(repo, ".git"), { recursive: true });
    expect(setupPathsStay(repo)).toEqual([".env", "config/dev.settings", "keys", ".env.local", ".env.development", ".env.production"]);
  });

  test("a landing place gets them trimmed, a link followed", () => {
    const place = path.join(dir, "place");
    git(repo, "worktree", "add", "-q", "--detach", place);
    write("config/dev.settings", `run --env PAY_KEY=${SECRET}\n`);
    syncCopies(resolveManifest(repo), repo, place, path.join(dir, "record"));
    expect(files(place)).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(place, ".env"), "utf8")).toStartWith(NOTE);
    expect(fs.existsSync(path.join(place, "config/dev.settings"))).toBe(false);
    expect(fs.lstatSync(path.join(place, "keys/link.txt")).isFile()).toBe(true);
    syncCopies(resolveManifest(repo), repo, place, path.join(dir, "record"));
    expect(files(place)).not.toContain(SECRET);
  });

  test("a laptop copy gets every setup file trimmed", async () => {
    const to = path.join(dir, "laptop");
    git(repo, "worktree", "add", "-q", "--detach", to);
    fs.rmSync(path.join(repo, "keys/link.txt"));
    expect((await fillSyncCopy(repo, to, readSyncScope(repo, null as never))).sort()).toEqual([".env", "config/dev.settings", "keys/pay.txt"]);
    expect(files(to)).not.toContain(SECRET);
  });

  test("a sync leaves them on each machine, whatever the person's own list lifts", async () => {
    const scope = readSyncScope(repo, { sync_always: ".env,keys/**" } as never)!;
    const snap = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo, scope, held: true });
    expect(git(repo, "ls-tree", "-r", "--name-only", snap.tree).split("\n")).toEqual([".codecast/leave-out", ".codecast/workspace.toml", "a.txt"]);
    expect(snap.skipped.map((s) => `${s.path} ${s.reason}`).sort()).toEqual([".env credential", "config/dev.settings credential", "keys/link.txt credential", "keys/pay.txt credential"]);
  });

  test("the main checkout's list holds in a worktree whose branch has none", () => {
    const old = path.join(dir, "old");
    git(repo, "worktree", "add", "-q", "-b", "old", old);
    fs.rmSync(path.join(old, ".codecast/leave-out"));
    expect(leftOutNames(old)).toEqual(["PAY_KEY", "NOT_THERE"]);
  });

  test("a worktree says how many entries it goes without, by what its files hold", () => {
    const to = path.join(dir, "tree");
    const copy = resolveManifest(repo).setup.copy;
    copyFiles(resolveManifest(repo), repo, to, { log: () => {} });
    expect(leaveOutLine(repo, to, copy)).toBe("leave-out list: applied, 1 entry left out of the setup files");
    // A tree from before the list keeps what it has, and says so.
    fs.writeFileSync(path.join(to, "keys/pay.txt"), SETUP);
    expect(leaveOutLine(repo, to, copy)).toBe("leave-out list: NOT fully applied, 1 entry on it still in this worktree's setup files (0 left out)");
    fs.rmSync(path.join(repo, ".codecast/leave-out"));
    expect(leaveOutLine(repo, to, copy)).toBeNull();
  });

  test("a list that cannot be read stops the copy", () => {
    list(`PORT\nPAY_KEY=${SECRET}\n`);
    expect(() => leftOutNames(repo)).toThrow(/^\.codecast\/leave-out line 2 is not the name of a setting$/); // a pasted value is not printed
    expect(() => setupPathsStay(repo)).toThrow();
    expect(() => readSyncScope(repo)).toThrow();
  });

  test("without a list everything is as before, byte for byte", async () => {
    fs.rmSync(path.join(repo, ".codecast/leave-out"));
    const to = path.join(dir, "tree");
    copyFiles(resolveManifest(repo), repo, to, { log: () => {} });
    expect(fs.readFileSync(path.join(to, ".env"), "utf8")).toBe(SETUP);
    expect(fs.lstatSync(path.join(to, "keys/link.txt")).isSymbolicLink()).toBe(true);
    expect(readSyncScope(repo, null)).toBeUndefined();
    expect(setupPathsStay(repo)).toEqual([]);
    const snap = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo, scope: readSyncScope(repo, null) });
    expect(git(repo, "show", `${snap.tree}:.env`)).toBe(SETUP.trim());
  });
});
