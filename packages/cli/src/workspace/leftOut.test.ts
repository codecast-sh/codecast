// A project's leave-out list: what a copy holds, and that every way a setup file reaches another tree keeps to it.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { copyFiles } from "./copy.js";
import { leftOutNames, withoutNames } from "./leftOut.js";
import { parseManifest } from "./manifest.js";
import { resolveManifest } from "./resolver.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import { readSyncScope } from "../cloud/syncScope.js";
import { runSide, type SnapshotResult } from "../cloud/syncSide.js";
import { credentialRule } from "../remote/credentialRule.js";
import { credentialsLeftInPath } from "../remote/moveCredentials.js";
import { copyGitignoredFiles, type RemoteHost } from "../remote/session-move.js";
import { createWipSnapshotStrict, snapshotTreeShell } from "../wipSnapshot.js";

const trim = (text: string, names = ["PAY_KEY"], rel = ".env") => withoutNames(rel, Buffer.from(text), names);
const NOTE = "# Left out of this copy by the project's setup: PAY_KEY. Ask for one by name with cast vault request.\n";

describe("a trimmed copy", () => {
  test("drops the setting, keeps every other byte and names it without its value", () => {
    const r = trim("# app\nPORT=3000\r\nPAY_KEY=value-one\nPAY_KEY_ID=7\nMY_PAY_KEY=8\n");
    expect(r.bytes.toString()).toBe(`${NOTE}# app\nPORT=3000\r\nPAY_KEY_ID=7\nMY_PAY_KEY=8\n`);
    expect(r.left).toEqual(["PAY_KEY"]);
  });

  test("the same buffer comes back when no listed name is set in the file", () => {
    for (const text of ["", "PORT=3000", "PAY_KEY_ID=7\n", "# PAY_KEY goes in the vault\n", "URL=https://x.test/?PAY_KEY\n"]) {
      const bytes = Buffer.from(text);
      const r = withoutNames(".env", bytes, ["PAY_KEY", "NOT_THERE"]);
      expect(r.bytes).toBe(bytes);
      expect(r.left).toEqual([]);
    }
  });

  test("a value goes whole, however it is written", () => {
    for (const setting of [
      "export PAY_KEY=value-one", "  PAY_KEY = value-one", "# PAY_KEY=value-one", "PAY_KEY='value-one'", 'PAY_KEY="one\\"\nvalue-one\nend"',
      "PAY_KEY='-----BEGIN\nvalue-one\n-----END'", "PAY_KEY=part\\\nvalue-one", 'PAY_KEY="never closed\nvalue-one', "PAY_KEY: value-one", "PAY_KEY: |\n  value-one\n  more", "PAY_KEY:\n  value-one",
      "PAY_KEY=first\nPAY_KEY=value-one",
    ]) {
      const text = trim(`A=1\n${setting}\nB=2\n`).bytes.toString();
      expect(text).toBe(`${NOTE}A=1\nB=2\n`);
    }
  });

  test("a copy of a copy keeps one note with everything left out so far", () => {
    const once = trim("PAY_KEY=a\nMAIL_KEY=b\nC=3\n").bytes;
    expect(withoutNames(".env", once, ["PAY_KEY"]).bytes).toBe(once);
    expect(withoutNames(".env", once, ["PAY_KEY", "MAIL_KEY"]).bytes.toString()).toBe(NOTE.replace("PAY_KEY.", "PAY_KEY, MAIL_KEY.") + "C=3\n");
  });

  test("JSON stays JSON", () => {
    const r = trim('{\n  "env": {\n    "PAY_KEY": "value-one",\n    "PORT": "3000"\n  }\n}\n', ["PAY_KEY"], "settings.json");
    expect(r.bytes.toString()).toBe('{\n  "env": {\n    "PORT": "3000"\n  }\n}\n');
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
  const manifest = (list: string) => write(".codecast/workspace.toml", `[setup]\ncopy = [".env", "config/dev.settings", "keys"]\n${list}`);
  const files = (root: string): string => fs.readdirSync(root, { recursive: true, encoding: "utf-8", withFileTypes: true })
    .filter((e) => e.isFile() && !`${e.parentPath}/`.includes("/.git/")).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8")).join("\n");

  beforeEach(() => {
    env = { ...process.env };
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "left-out-")));
    repo = path.join(dir, "repo"); home = path.join(dir, "home");
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(repo);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), CODECAST_CONFIG_DIR: path.join(home, ".codecast") });
    git(repo, "init", "-q", "-b", "main");
    manifest('leave_out = ["PAY_KEY", "NOT_THERE"]\n');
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

  test("the fallback worktree", () => {
    const made = createWorktreeLegacy(repo, "plain", () => {});
    expect(made).toHaveProperty("worktreePath");
    const to = (made as { worktreePath: string }).worktreePath;
    expect(fs.readFileSync(path.join(to, ".env"), "utf8")).toBe(`${NOTE}PORT=3000\n`);
  });

  test("a move sends its setup files trimmed and leaves them out of its snapshot", async () => {
    fs.rmSync(path.join(repo, "keys/link.txt")); // a move refuses a folder with a link in it
    const sent: string[] = [];
    const host = { user: "cast", address: "198.51.100.7", keyPath: "/dev/null", remoteBaseDir: "/home/cast" } as RemoteHost;
    const copied = copyGitignoredFiles(host, repo, "/home/cast/repo", { rsync: (a) => sent.push(fs.readFileSync(a[a.length - 2]!, "utf8")), mkdirRemote: () => {}, onWarn: () => {} });
    expect(copied).toContain(".env");
    expect(sent.length).toBe(copied.length);
    expect(sent.join("\n")).not.toContain(SECRET);
    const rule = credentialRule(repo);
    const snap = await createWipSnapshotStrict(repo, { leave: rule.leave });
    expect(git(repo, "ls-tree", "-r", "--name-only", snap!.sha).split("\n")).toEqual([".codecast/workspace.toml", "a.txt"]);
    const tree = execFileSync("sh", ["-c", snapshotTreeShell(path.join(dir, "index"), [], rule)], { cwd: repo, encoding: "utf-8" }).trim();
    expect(git(repo, "ls-tree", "-r", "--name-only", tree).split("\n")).toEqual([".codecast/workspace.toml", "a.txt"]);
    expect((await credentialsLeftInPath(repo)).map((f) => path.relative(repo, f))).not.toContain("a.txt");
  });

  test("a plain folder's setup files are held back from the whole copy", async () => {
    fs.rmSync(path.join(repo, ".git"), { recursive: true });
    const left = (await credentialsLeftInPath(repo)).map((f) => path.relative(repo, f)).sort();
    expect(left).toEqual([".env", "config/dev.settings", "keys/link.txt", "keys/pay.txt"]);
  });

  test("a sync leaves them on each machine, whatever the person's own list lifts", async () => {
    const scope = readSyncScope(repo, { sync_always: ".env,keys/**" } as never)!;
    const snap = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo, scope });
    expect(git(repo, "ls-tree", "-r", "--name-only", snap.tree).split("\n")).toEqual([".codecast/workspace.toml", "a.txt"]);
    expect(snap.skipped.map((s) => `${s.path} ${s.reason}`).sort()).toEqual([".env credential", "config/dev.settings credential", "keys/ credential"]);
    expect(await runSide<string[]>({ op: "credentials", cwd: repo, scope, paths: [".env", "a.txt", "config"] })).toEqual([".env", "config/dev.settings"]);
  });

  test("the main checkout's list holds in a worktree whose branch has none", () => {
    const old = path.join(dir, "old");
    git(repo, "worktree", "add", "-q", "-b", "old", old);
    write(".codecast/workspace.toml", `[setup]\ncopy = [".env"]\n`, old);
    expect(leftOutNames(old)).toEqual(["PAY_KEY", "NOT_THERE"]);
  });

  test("a list that cannot be read stops the copy", () => {
    manifest('leave_out = ["PAY KEY"]\n');
    expect(() => leftOutNames(repo)).toThrow("not the name of a setting");
    expect(() => credentialRule(repo)).toThrow();
    expect(() => readSyncScope(repo)).toThrow();
  });

  test("without a list everything is as before, byte for byte", async () => {
    manifest("");
    expect(parseManifest(path.join(repo, ".codecast/workspace.toml"))!.setup).not.toHaveProperty("leaveOut");
    const to = path.join(dir, "tree");
    copyFiles(resolveManifest(repo), repo, to, { log: () => {} });
    expect(fs.readFileSync(path.join(to, ".env"), "utf8")).toBe(SETUP);
    expect(fs.lstatSync(path.join(to, "keys/link.txt")).isSymbolicLink()).toBe(true);
    expect(readSyncScope(repo, null)).toEqual({ always: [], never: [], copyList: [".env", "config/dev.settings", "keys"] });
    expect(credentialRule(repo)).toMatchObject({ except: [".env", "config/dev.settings", "keys"] });
    expect(credentialRule(repo)).not.toHaveProperty("also");
    const snap = await runSide<SnapshotResult>({ op: "snapshot", cwd: repo, scope: readSyncScope(repo, null) });
    expect(git(repo, "show", `${snap.tree}:.env`)).toBe(SETUP.trim());
  });
});
