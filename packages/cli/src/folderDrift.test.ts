import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRepoResolver, DRIFT_RECENT_MS, FolderDriftTracker, shellCdTargets, toolCallFolders, type DriftToolCall } from "./folderDrift";

// A home like this machine's: a dotfiles repo at ~, two repos under ~/code,
// worktrees of one of them (absolute and relative gitdir), and dot-folders.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folder-drift-")));
const teamApp = path.join(home, "code", "team-app");
const sit = path.join(home, "code", "sit");
const worktree = path.join(teamApp, ".codecast", "worktrees", "wt");
const relWorktree = path.join(home, "code", "team-app-worktrees", "rel");
for (const dir of [
  path.join(home, ".git"),
  path.join(teamApp, ".git", "worktrees", "wt"),
  path.join(teamApp, ".git", "worktrees", "rel"),
  path.join(sit, ".git"),
  path.join(sit, "app"),
  worktree,
  relWorktree,
  path.join(home, ".nvm", "repo", ".git"),
  path.join(home, "notes"),
  path.join(teamApp, "outreach", ".git", "hooks"),
]) fs.mkdirSync(dir, { recursive: true });
for (const repo of [home, teamApp, sit, path.join(home, ".nvm", "repo")]) fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${path.join(teamApp, ".git", "worktrees", "wt")}\n`);
fs.writeFileSync(path.join(relWorktree, ".git"), "gitdir: ../../team-app/.git/worktrees/rel\n");
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const NOW = Date.UTC(2026, 10, 29, 12);
const bash = (command: string): DriftToolCall => ({ name: "Bash", input: { command } });
const at = (call: DriftToolCall, timestamp = NOW) => ({ timestamp, toolCalls: [call] });
const tracker = () => new FolderDriftTracker(home, { now: () => NOW });

describe("toolCallFolders", () => {
  test("file tools count the file's folder; search tools their folder", () => {
    expect(toolCallFolders({ name: "Read", input: { file_path: `${sit}/README.md` } }, teamApp, home)).toEqual([sit]);
    expect(toolCallFolders({ name: "Grep", input: { pattern: "x", path: "~/code/sit" } }, teamApp, home)).toEqual([sit]);
    expect(toolCallFolders({ name: "Grep", input: { pattern: "x" } }, teamApp, home)).toEqual([]);
  });

  test("a shell command counts only the folders it cds into, not paths it mentions", () => {
    expect(shellCdTargets("cd ~/code/sit && git log | head; cat ~/code/team-app/CLAUDE.md", teamApp, home)).toEqual([sit]);
    expect(shellCdTargets("cd app && ls", sit, home)).toEqual([path.join(sit, "app")]);
    expect(shellCdTargets(`git commit -m "move ~/code/sit/app"; cast send jx7 - <<'EOF'\nsee ${sit}/x and cd later\nEOF`, teamApp, home)).toEqual([]);
    expect(shellCdTargets(`/usr/local/bin/bash -lc "cd ~/code/sit && rg x"`, teamApp, home)).toEqual([sit]);
  });

  test("Codex shell_command: the folder in cwd, and cd targets against it", () => {
    // Real shapes, anonymised.
    const withCwd = { name: "shell_command", input: { command: `/usr/local/bin/bash -lc "rg -n 'top 50|ranked' outreach --glob '*.md'"`, cwd: sit } };
    const plain = { name: "shell_command", input: { command: "cast task context ct-52037 2>&1 | head -150", description: "Read task context" } };
    const cdIn = { name: "shell_command", input: { command: "/usr/local/bin/bash -lc 'cd app && ls'", cwd: sit } };
    expect(toolCallFolders(withCwd, teamApp, home)).toEqual([sit]);
    expect(toolCallFolders(plain, teamApp, home)).toEqual([]);
    expect(toolCallFolders(cdIn, teamApp, home)).toEqual([sit, path.join(sit, "app")]);
  });

  test("Codex exec: each tools.exec_command's workdir and cd targets", () => {
    // Real shapes, anonymised: the JS the model wrote, as the parser stores it ({ input }).
    const workdir = `const r = await tools.exec_command({cmd:"pwd && git status --short && printf '\\\\n--- DIFF STAT ---\\\\n' && git diff --stat 2c98faa5","workdir":"${worktree}","yield_time_ms":10000,"max_output_tokens":20000}); text(r.output);\n`;
    const cdOnly = `const r = await tools.exec_command({cmd:"cd ~/code/sit && cast task ls -q \\"memo review\\" --json || true"}); text(r.output);\nconst s = await tools.exec_command("cd ~/code/sit/app && ls");`;
    expect(toolCallFolders({ name: "exec", input: { input: workdir } }, sit, home)).toEqual([worktree]);
    expect(toolCallFolders({ name: "exec", input: { input: cdOnly } }, teamApp, home)).toEqual([sit, path.join(sit, "app")]);
  });

  test("older Codex shapes: shell argv with workdir, exec_command, apply_patch", () => {
    expect(toolCallFolders({ name: "shell", input: { command: ["bash", "-lc", "ls"], workdir: sit } }, teamApp, home)).toEqual([sit]);
    expect(toolCallFolders({ name: "exec_command", input: { cmd: "rg x", workdir: sit } }, teamApp, home)).toEqual([sit]);
    expect(toolCallFolders({ name: "apply_patch", input: { input: "*** Begin Patch\n*** Update File: app/x.ts\n@@\n*** End Patch" } }, sit, home)).toEqual([path.join(sit, "app")]);
  });
});

describe("createRepoResolver", () => {
  test("nearest repo; a worktree (absolute or relative gitdir) is its main checkout", () => {
    const repoOf = createRepoResolver(home);
    expect(repoOf(path.join(sit, "app", "deep"))).toBe(sit);
    expect(repoOf(path.join(worktree, "src"))).toBe(teamApp);
    expect(repoOf(relWorktree)).toBe(teamApp);
    // A stray .git folder with no HEAD is not a repo: the folder belongs to the repo above it.
    expect(repoOf(path.join(teamApp, "outreach", "src"))).toBe(teamApp);
  });

  test("only folders under home and outside its dot-folders count; home itself is no repo", () => {
    const repoOf = createRepoResolver(home);
    expect(repoOf(path.join(home, "code"))).toBeNull();
    expect(repoOf(path.join(home, "notes"))).toBeNull();
    expect(repoOf(path.join(home, ".nvm", "repo"))).toBeNull();
    expect(repoOf(path.join(home, ".claude", "projects"))).toBeNull();
    expect(repoOf("/tmp/scratch")).toBeNull();
    expect(repoOf("/opt/repo")).toBeNull();
  });

  test("a cached 'no repo' expires, so a fresh clone is recognised", () => {
    let now = NOW;
    const repoOf = createRepoResolver(home, () => now);
    const clone = path.join(home, "code", "fresh");
    fs.mkdirSync(path.join(clone, "src"), { recursive: true });
    expect(repoOf(path.join(clone, "src"))).toBeNull();
    fs.mkdirSync(path.join(clone, ".git"));
    fs.writeFileSync(path.join(clone, ".git", "HEAD"), "ref: refs/heads/main\n");
    now += 5 * 60_000;
    expect(repoOf(path.join(clone, "src"))).toBeNull();
    now += 6 * 60_000;
    expect(repoOf(path.join(clone, "src"))).toBe(clone);
  });
});

describe("FolderDriftTracker", () => {
  test("replays a misfiled session's opening (jx70y7r): fires on the third ~/code/sit call", () => {
    // msgs 4, 6, 8, 10, 12 of the real session, started in ~/code/team-app (anonymised).
    const t = tracker();
    const scratch = "/private/tmp/claude-501/-home-code-team-app/5b99d522/scratchpad/shots";
    expect(t.observe("c1", teamApp, [at(bash("git ls-files | grep -i practice | head -30; ls ~/code | head -80; cast search \"practices app\" 2>&1 | head -40"))])).toBeNull();
    expect(t.observe("c1", teamApp, [at(bash("cd ~/code/sit && git log --oneline | head -30 && ls && cat CLAUDE.md 2>/dev/null | head -120"))])).toBeNull();
    expect(t.observe("c1", teamApp, [at(bash("cast read jx7aaaa#k0000000000000000000000000000000 -c 3 2>&1 | head -80; cast context \"redesign Practices app sit UX\" 2>&1 | head -60"))])).toBeNull();
    expect(t.observe("c1", teamApp, [at(bash("cd ~/code/sit && git status --short | head; wc -l docs/design-system.md app/static/sit/*.css 2>/dev/null; cat docs/design-system.md"))])).toBeNull();
    expect(t.observe("c1", teamApp, [at(bash(`cd ~/code/sit && sed -n 1,80p scripts/overflow/check.sh; mkdir -p ${scratch}`))])).toBe(sit);
    // Once per conversation and repo, whatever the report's outcome.
    expect(t.observe("c1", teamApp, [1, 2, 3].map(() => at(bash("cd ~/code/sit && ls"))))).toBeNull();
  });

  test("a first sync of old history reports nothing; only the last hour counts", () => {
    const t = tracker();
    const old = NOW - DRIFT_RECENT_MS - 1;
    expect(t.observe("c", teamApp, [1, 2, 3, 4, 5].map(() => at(bash("cd ~/code/sit && ls"), old)))).toBeNull();
    // The old calls left no tally behind: two recent ones are still short of three.
    expect(t.observe("c", teamApp, [1, 2].map(() => at(bash("cd ~/code/sit && ls"))))).toBeNull();
    expect(t.observe("c", teamApp, [at(bash("cd ~/code/sit && ls"), NOW - DRIFT_RECENT_MS + 1000)])).toBe(sit);
  });

  test("the session's own calls dilute the share below 75%", () => {
    const own = at({ name: "Read", input: { file_path: `${teamApp}/a.ts` } });
    const sitCall = () => at(bash("cd ~/code/sit && ls"));
    expect(tracker().observe("c", teamApp, [own, sitCall(), sitCall(), sitCall()])).toBe(sit);
    const u = tracker();
    expect(u.observe("c", teamApp, [own, own, sitCall(), sitCall(), sitCall()])).toBeNull();
    // Two more sit calls bring it to 5/7 = 71%, a third to 6/8 = 75%.
    expect(u.observe("c", teamApp, [sitCall(), sitCall()])).toBeNull();
    expect(u.observe("c", teamApp, [sitCall()])).toBe(sit);
  });

  test("never the session's own repo or a worktree of it; never a session whose folder is in no repo", () => {
    const t = tracker();
    expect(t.observe("c", teamApp, [1, 2, 3, 4].map(() => at({ name: "Edit", input: { file_path: `${worktree}/src/a.ts` } })))).toBeNull();
    expect(t.observe("c", sit, [1, 2, 3].map(() => at({ name: "Read", input: { file_path: `${sit}/x` } })))).toBeNull();
    expect(t.observe("d", path.join(home, "notes"), [1, 2, 3].map(() => at(bash("cd ~/code/sit && ls"))))).toBeNull();
  });

  test("conversations are counted apart", () => {
    const t = tracker();
    const sitCalls = (n: number) => Array.from({ length: n }, () => at(bash("cd ~/code/sit && ls")));
    expect(t.observe("a", teamApp, sitCalls(3))).toBe(sit);
    expect(t.observe("b", teamApp, sitCalls(2))).toBeNull();
    expect(t.observe("b", teamApp, sitCalls(1))).toBe(sit);
  });
});
