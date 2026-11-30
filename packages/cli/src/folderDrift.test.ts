import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRepoResolver, FolderDriftTracker, shellCommandPaths, toolCallPaths } from "./folderDrift";

// A home like this machine's: a dotfiles repo at ~, two repos under ~/code,
// a worktree of one of them, and the agent folders that never count.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folder-drift-")));
const unionMobile = path.join(home, "code", "union-mobile");
const sit = path.join(home, "code", "sit");
const worktree = path.join(unionMobile, ".codecast", "worktrees", "wt");
for (const dir of [path.join(home, ".git"), path.join(unionMobile, ".git", "worktrees", "wt"), path.join(sit, ".git"), worktree, path.join(home, ".claude", "projects"), path.join(sit, "app")]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(unionMobile, ".git", "worktrees", "wt")}\n`);
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const bash = (command: string) => ({ name: "Bash", input: { command } });

describe("toolCallPaths", () => {
  test("file tools name their path; shell commands their cd targets and absolute or ~/ words", () => {
    expect(toolCallPaths({ name: "Read", input: { file_path: `${sit}/README.md` } }, unionMobile, home)).toEqual([`${sit}/README.md`]);
    expect(toolCallPaths({ name: "Grep", input: { pattern: "x", path: "~/code/sit" } }, unionMobile, home)).toEqual([sit]);
    expect(toolCallPaths({ name: "Grep", input: { pattern: "x" } }, unionMobile, home)).toEqual([]);
    expect(shellCommandPaths("cd ~/code/sit && git log | head; cat ~/code/sit/CLAUDE.md 2>/dev/null", unionMobile, home))
      .toEqual([sit, `${sit}/CLAUDE.md`, "/dev/null"]);
    expect(shellCommandPaths("cd app && ls", sit, home)).toEqual([path.join(sit, "app")]);
    expect(shellCommandPaths("bun test src/x.test.ts --out=/tmp/o >/tmp/log", sit, home)).toEqual(["/tmp/o", "/tmp/log"]);
  });

  test("Codex shell calls read their workdir and argv; a patch names its files", () => {
    expect(toolCallPaths({ name: "shell", input: { command: ["bash", "-lc", "ls"], workdir: sit } }, unionMobile, home)).toEqual([sit]);
    expect(toolCallPaths({ name: "exec_command", input: { cmd: "cd ~/code/sit && rg x" } }, unionMobile, home)).toEqual([sit]);
    expect(toolCallPaths({ name: "apply_patch", input: { input: "*** Begin Patch\n*** Update File: app/x.ts\n@@\n*** End Patch" } }, sit, home))
      .toEqual([path.join(sit, "app", "x.ts")]);
  });
});

describe("createRepoResolver", () => {
  test("nearest repo; a worktree is its main checkout; home and the agent folders are no repo", () => {
    const repoOf = createRepoResolver(home);
    expect(repoOf(path.join(sit, "app", "missing.ts"))).toBe(sit);
    expect(repoOf(path.join(worktree, "src", "a.ts"))).toBe(unionMobile);
    expect(repoOf(path.join(home, "code"))).toBeNull();
    expect(repoOf(path.join(home, ".claude", "projects", "x.jsonl"))).toBeNull();
    expect(repoOf("/tmp/scratch")).toBeNull();
  });
});

describe("FolderDriftTracker", () => {
  test("replays jx70y7r's opening: fires on the third ~/code/sit call", () => {
    // msgs 4, 6, 8, 10, 12 of the real session, started in ~/code/union-mobile.
    const t = new FolderDriftTracker(home);
    const scratch = "/private/tmp/claude-501/-Users-jasonbenn-code-union-mobile/5b99d522/scratchpad/shots";
    expect(t.observe("c1", unionMobile, [bash("git ls-files | grep -i practice | head -30; ls ~/code | head -80; cast search \"practices app\" 2>&1 | head -40")])).toBeNull();
    expect(t.observe("c1", unionMobile, [bash("cd ~/code/sit && git log --oneline | head -30 && ls && cat CLAUDE.md 2>/dev/null | head -120")])).toBeNull();
    expect(t.observe("c1", unionMobile, [bash("cast read jx73jdx#k1733k78wq5w25rqqdvw0rgr9x8h729w -c 3 2>&1 | head -80; cast context \"redesign Practices app sit UX\" 2>&1 | head -60")])).toBeNull();
    expect(t.observe("c1", unionMobile, [bash("cd ~/code/sit && git status --short | head; wc -l docs/design-system.md app/static/sit/*.css 2>/dev/null; cat docs/design-system.md")])).toBeNull();
    expect(t.observe("c1", unionMobile, [bash(`cd ~/code/sit && sed -n 1,80p scripts/overflow/check.sh; mkdir -p ${scratch}`)])).toBe(sit);
    // Reported once per daemon run.
    expect(t.observe("c1", unionMobile, [bash("cd ~/code/sit && ls")])).toBeNull();
  });

  test("the session's own calls dilute the share below 75%", () => {
    const t = new FolderDriftTracker(home);
    const own = { name: "Read", input: { file_path: `${unionMobile}/a.ts` } };
    expect(t.observe("c", unionMobile, [own, bash("cd ~/code/sit && ls"), bash("cd ~/code/sit && ls"), bash("cd ~/code/sit && ls")])).toBe(sit);
    const u = new FolderDriftTracker(home);
    expect(u.observe("c", unionMobile, [own, own, bash("cd ~/code/sit && ls"), bash("cd ~/code/sit && ls"), bash("cd ~/code/sit && ls")])).toBeNull();
    // Two more sit calls bring it to 5/7 = 71%, a third to 6/8 = 75%.
    expect(u.observe("c", unionMobile, [bash("cd ~/code/sit && ls"), bash("cd ~/code/sit && ls")])).toBeNull();
    expect(u.observe("c", unionMobile, [bash("cd ~/code/sit && ls")])).toBe(sit);
  });

  test("never the session's own repo, a worktree of it, or paths in no repo", () => {
    const t = new FolderDriftTracker(home);
    const calls = [1, 2, 3, 4].map(() => ({ name: "Edit", input: { file_path: `${worktree}/src/a.ts` } }));
    expect(t.observe("c", unionMobile, calls)).toBeNull();
    expect(t.observe("c", unionMobile, [1, 2, 3].map(() => bash("ls ~/code /tmp ~/.claude/projects")))).toBeNull();
    expect(t.observe("c", sit, [1, 2, 3].map(() => ({ name: "Read", input: { file_path: `${sit}/x` } })))).toBeNull();
  });

  test("a report that failed can fire again; conversations are counted apart", () => {
    const t = new FolderDriftTracker(home);
    const three = [1, 2, 3].map(() => bash("cd ~/code/sit && ls"));
    expect(t.observe("a", unionMobile, three)).toBe(sit);
    expect(t.observe("b", unionMobile, three.slice(0, 2))).toBeNull();
    t.retryLater("a", sit);
    expect(t.observe("a", unionMobile, [bash("cd ~/code/sit && ls")])).toBe(sit);
  });
});
