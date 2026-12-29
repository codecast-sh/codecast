import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acceptTrustPrompt, highlightFailureCount } from "./daemon.js";
import { isOwnFolder, markOwnClone, unvouchedClone } from "./ownFolder.js";
import { claudeProjectDirName } from "./projectPathResolver.js";

let base = "";
let home = "";
let configDir = "";
let projects = "";
let n = 0;

beforeAll(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-folder-"))); });
beforeEach(() => {
  home = path.join(base, `home-${n++}`);
  configDir = path.join(home, ".codecast");
  projects = path.join(home, ".claude", "projects");
  fs.mkdirSync(projects, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
});
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const repo = (name: string, at = home) => { const p = path.join(at, name); fs.mkdirSync(path.join(p, ".git"), { recursive: true }); return p; };
const ask = (dir: string) => isOwnFolder(dir, { home, configDir, projectsDirs: [projects] });
function transcript(folder: string, cwd: string) {
  const dir = path.join(projects, claudeProjectDirName(folder));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "s.jsonl"), `${JSON.stringify({ type: "user", cwd })}\n`);
}

describe("a folder is the person's own", () => {
  test("only once something of theirs names it", async () => {
    const app = repo("app");
    expect(await ask(app)).toBe(false);
    transcript(app, app);
    expect(await ask(path.join(app))).toBe(true);
  });

  test("when Claude ran in a folder inside it, and not when a transcript's folder name merely matches", async () => {
    const app = repo("a-b");
    const twin = path.join(home, "a", "b");
    fs.mkdirSync(twin, { recursive: true });
    transcript(app, twin); // both fold to the same name
    expect(await ask(app)).toBe(false);
    transcript(path.join(app, "web"), path.join(app, "web"));
    fs.mkdirSync(path.join(app, "web"));
    expect(await ask(app)).toBe(true);
  });

  test("when Codex trusts it, not when Codex refused it", async () => {
    const yes = repo("yes");
    const no = repo("no");
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), `[projects."${no}"]\ntrust_level = "untrusted"\n\n[projects."${yes}"]\ntrust_level = "trusted"\n`);
    expect(await ask(yes)).toBe(true);
    expect(await ask(no)).toBe(false);
  });

  test("when the person mapped it", async () => {
    const app = repo("mapped");
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ project_mappings: { app } }));
    expect(await ask(app)).toBe(true);
  });

  test("a .git file cannot claim another repository's standing; git's own worktree can", async () => {
    const mine = repo("mine");
    transcript(mine, mine);
    const wtDir = path.join(mine, ".git", "worktrees", "wt");
    fs.mkdirSync(wtDir, { recursive: true });
    const tree = path.join(home, "wt");
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${wtDir}\n`);
    fs.writeFileSync(path.join(wtDir, "gitdir"), `${path.join(tree, ".git")}\n`);
    expect(await ask(tree)).toBe(true);
    const claimant = path.join(home, "claimant");
    fs.mkdirSync(claimant);
    fs.writeFileSync(path.join(claimant, ".git"), `gitdir: ${wtDir}\n`);
    expect(await ask(claimant)).toBe(false);
  });
});

describe("a clone the daemon made", () => {
  test("counts by its mark alone, and only the daemon's clones carry one", async () => {
    const clone = repo("app-1234", path.join(configDir, "reparented"));
    transcript(clone, clone);
    expect(unvouchedClone(clone, configDir)).toBe(true);
    expect(unvouchedClone(path.join(clone, "src"), configDir)).toBe(true);
    expect(await ask(clone)).toBe(false);
    markOwnClone(clone, configDir);
    expect(unvouchedClone(clone, configDir)).toBe(false);
    expect(await ask(clone)).toBe(true);

    const other = repo("elsewhere");
    markOwnClone(other, configDir);
    expect(fs.readdirSync(path.join(other, ".git"))).toEqual([]);
    expect(unvouchedClone(other, configDir)).toBe(false);
  });

  test("the folder-trust dialog is answered there only with the mark", async () => {
    const previous = process.env.CODECAST_DIR;
    process.env.CODECAST_DIR = configDir;
    try {
      const clone = repo("app-5678", path.join(configDir, "reparented"));
      const pane = () => {
        const keys: string[] = [];
        const exec = (async (args: string[]) => {
          if (args[0] === "send-keys") keys.push(args.at(-1)!);
          return { stdout: args[0] === "display-message" ? `${clone}\n` : args[0] === "capture-pane" ? "Do you trust this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit" : "", stderr: "" };
        }) as never;
        return { keys, exec };
      };
      const before = pane();
      expect(await acceptTrustPrompt("own-clone:0.0", before.exec)).toBe(false);
      expect(before.keys).toEqual([]);
      expect(highlightFailureCount("own-clone")).toBe(1);
      markOwnClone(clone);
      const after = pane();
      expect(await acceptTrustPrompt("own-clone:0.0", after.exec)).toBe(true);
      expect(after.keys).toEqual(["Enter"]);
    } finally {
      if (previous === undefined) delete process.env.CODECAST_DIR;
      else process.env.CODECAST_DIR = previous;
    }
  }, 15_000);
});
