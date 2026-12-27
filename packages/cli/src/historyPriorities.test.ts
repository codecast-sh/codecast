import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "./proc.js";
import type { BlameCommitMeta } from "./blame.js";
import { blameRefsNewestFirst, formatPriorityGroups, groupByPriority, historyPathsOf, historyPrioritiesHookOutput, shellWords, type PriorityGroup } from "./historyPriorities.js";
import { SESSION_TRAILER_HOOK } from "./sessionTrailerHook.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hist-pri-"));

// What a session was told is kept under the CLI state directory: this suite has its own.
const priorDir = process.env.CODECAST_DIR;
process.env.CODECAST_DIR = tmp();
afterAll(() => {
  if (priorDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = priorDir;
});

describe("historyPathsOf", () => {
  const files = new Set(["/r/packages/shared/contracts/inboxProjection.ts", "/r/a.ts", "/w/b.ts"]);
  const exists = (p: string) => files.has(p);
  const of = (cmd: string, cwd = "/r") => historyPathsOf(cmd, cwd, exists);

  test("the forms agents type: -L ranges, -S, paths after --, blame of a file", () => {
    expect(of(`git log -L '/export function declaredBlockHolds/,+6:packages/shared/contracts/inboxProjection.ts' --oneline origin/main`))
      .toEqual({ cwd: "/r", paths: ["/r/packages/shared/contracts/inboxProjection.ts"] });
    expect(of(`git log -S"declaredBlockHolds" --oneline origin/main -- packages/shared/contracts/inboxProjection.ts a.ts | head`)?.paths)
      .toEqual(["/r/packages/shared/contracts/inboxProjection.ts", "/r/a.ts"]);
    expect(of("git blame -L 10,20 a.ts")?.paths).toEqual(["/r/a.ts"]);
    expect(of("git log --format='%h %ad %s' --date=short -- a.ts")?.paths).toEqual(["/r/a.ts"]);
  });

  test("follows cd and -C to the directory the command reads", () => {
    expect(of("cd /w && git log --oneline -5 -- b.ts")).toEqual({ cwd: "/w", paths: ["/w/b.ts"] });
    expect(of("git -C /w log -- b.ts")).toEqual({ cwd: "/w", paths: ["/w/b.ts"] });
  });

  test("reads nothing from a command with no file history", () => {
    expect(of("git log --oneline -3 origin/main")).toBeNull();
    expect(of("git commit -m 'log a.ts'")).toBeNull();
    expect(of("cast read jx78b43 --grep 'git log'")).toBeNull();
    expect(of("git log --oneline -- .")).toBeNull();
  });

  test("shellWords keeps quoted words whole and splits separators", () => {
    expect(shellWords(`cd "a b" && git log -L'/x y/,+2:f.ts'|head`)).toEqual(["cd", "a b", "&&", "git", "log", "-L/x y/,+2:f.ts", "|", "head"]);
  });
});

const pri255 = { id: "pri-255", title: "Inbox states for sleeping sessions", status: "active" };
const pri180 = { id: "pri-180", title: "One Close button for sidebar", status: "quiet" };

describe("grouping", () => {
  test("one line per priority, most sessions first, each session once; sessions with no priority drop out", () => {
    const groups = groupByPriority([
      { conversation_id: "jx79znxgm0", title: "Sidebar classification audit", priority: pri255 },
      { conversation_id: "jx71a1q39s", title: "Close warning, dormant", priority: pri180 },
      { conversation_id: "jx7aezn8xx", title: "Inbox sleep states design", priority: pri255 },
      { conversation_id: "jx79znxgm0", title: "Sidebar classification audit", priority: pri255 },
      { conversation_id: "jx7nothing", title: "No priority" },
    ]);
    expect(formatPriorityGroups(groups)).toEqual([
      "pri-255 Inbox states for sleeping sessions (active) · 2 sessions: jx79znx Sidebar classification audit · jx7aezn Inbox sleep states design",
      "pri-180 One Close button for sidebar (quiet) · 1 session: jx71a1q Close warning, dormant",
    ]);
  });

  test("past four sessions, the line names the command that lists the rest", () => {
    const sessions = ["a", "b", "c", "d", "e", "f"].map((c) => ({ id: `jx7${c}${c}${c}${c}`, title: c }));
    expect(formatPriorityGroups([{ priority: pri255, sessions }])).toEqual([
      "pri-255 Inbox states for sleeping sessions (active) · 6 sessions: jx7aaaa a · jx7bbbb b · jx7cccc c · jx7dddd d · +2 more: `cast priorities show pri-255`",
    ]);
  });

  test("blame's sessions come newest commit first, the writer and committer of each line", () => {
    const ref = (id: string) => ({ conversation_id: `${id}xxx`, title: id, priority: pri255 });
    const parsed = {
      lines: [
        { sha: "old", finalLine: 1, content: "a" },
        { sha: "new", finalLine: 2, content: "b" },
        { sha: "mid", finalLine: 3, content: "c" },
      ],
      commits: new Map([["old", 100], ["new", 300], ["mid", 200]].map(([sha, t]) => [sha as string, { authorTime: t as number } as BlameCommitMeta])),
    };
    const resolution = {
      bySha: new Map([["old", ref("jx7old1")], ["new", ref("jx7new1")], ["mid", ref("jx7mid1")]]),
      byLine: new Map([["c", ref("jx7wrt1")]]),
    };
    expect(blameRefsNewestFirst(parsed, resolution).map((r) => r.title)).toEqual(["jx7new1", "jx7wrt1", "jx7mid1", "jx7old1"]);
    expect(groupByPriority(blameRefsNewestFirst(parsed, resolution))[0].sessions.map((s) => s.id)).toEqual(["jx7new1", "jx7wrt1", "jx7mid1", "jx7old1"]);
  });
});

describe("the hook's answer", () => {
  const on = () => true;
  const groups: PriorityGroup[] = [{ priority: pri255, sessions: [{ id: "jx79znx", title: "Sidebar classification audit" }] }];
  const call = (command: string, session = `s-${Math.random()}`, cwd = tmp()) =>
    JSON.stringify({ session_id: session, cwd, tool_name: "Bash", tool_input: { command } });

  test("names the priorities as PreToolUse context, once per session behind the lines, and looks a file up once", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "f.ts"), "x");
    const session = `s-${Math.random()}`;
    let asked: string[] = [];
    const lookup = async (_cwd: string, paths: string[]) => { asked = paths; return groups; };
    const first = JSON.parse(await historyPrioritiesHookOutput(call("git log -- f.ts", session, dir), {}, lookup, on));
    expect(first.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(first.hookSpecificOutput.additionalContext).toContain("pri-255 Inbox states for sleeping sessions (active) · 1 session: jx79znx");
    expect(asked).toEqual([path.join(dir, "f.ts")]);
    const told = path.join(process.env.CODECAST_DIR!, "tmp", "history-priorities", session.replace(/[^a-zA-Z0-9_-]/g, "_"));
    expect(fs.statSync(told).mode & 0o777).toBe(0o600);
    asked = [];
    expect(await historyPrioritiesHookOutput(call("git log -- f.ts", session, dir), {}, lookup, on)).toBe("");
    expect(asked).toEqual([]);
    // Another file's history: the priority comes back only with sessions not yet named.
    fs.writeFileSync(path.join(dir, "g.ts"), "x");
    const more: PriorityGroup[] = [{ priority: pri255, sessions: [{ id: "jx79znx", title: "Sidebar classification audit" }, { id: "jx797wf", title: "Needs-you classification" }] }];
    const second = JSON.parse(await historyPrioritiesHookOutput(call("git log -- g.ts", session, dir), {}, async () => more, on)).hookSpecificOutput.additionalContext;
    expect(second).toContain("pri-255 Inbox states for sleeping sessions (active) · 1 session: jx797wf Needs-you classification");
    expect(second).not.toContain("jx79znx");
  });

  test("spends nothing when priorities were not on at a recent session start here", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "f.ts"), "x");
    let looked = false;
    expect(await historyPrioritiesHookOutput(call("git log -- f.ts", undefined, dir), {}, async () => { looked = true; return groups; }, () => false)).toBe("");
    expect(looked).toBe(false);
  });

  test("says nothing for other commands, other tools, or a history with no priorities", async () => {
    const lookup = async () => groups;
    expect(await historyPrioritiesHookOutput(call("git status"), {}, lookup)).toBe("");
    expect(await historyPrioritiesHookOutput(JSON.stringify({ tool_name: "Read", tool_input: {} }), {}, lookup)).toBe("");
    expect(await historyPrioritiesHookOutput("not json", {}, lookup)).toBe("");
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "f.ts"), "x");
    expect(await historyPrioritiesHookOutput(call("git log -- f.ts", undefined, dir), {}, async () => [], on)).toBe("");
  });
});

describe("the hook script", () => {
  test("hands a git log or git blame to the history verb, a commit to the trailer, and a command matching both to the trailer first", () => {
    const bin = tmp();
    const log = path.join(bin, "called");
    // The fake trailer verb rewrites only a real `git commit`, as the real one does.
    fs.writeFileSync(path.join(bin, "cast"), [
      "#!/bin/sh",
      `printf '%s\\n' "$1" >> ${log}`,
      `if [ "$1" = _session-trailer ]; then case "$(cat)" in *'"git commit'*) echo '{"rewritten":true}' ;; esac; fi`,
      "",
    ].join("\n"), { mode: 0o755 });
    const script = path.join(bin, "hook.sh");
    fs.writeFileSync(script, SESSION_TRAILER_HOOK, { mode: 0o755 });
    const run = (command: string, cwd = "/src") => {
      fs.rmSync(log, { force: true });
      const r = spawnSync("/bin/bash", [script], { input: JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command } }), encoding: "utf-8", env: { PATH: `${bin}:/usr/bin:/bin`, HOME: bin } });
      expect(r.status).toBe(0);
      return { verbs: fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n") : [], stdout: r.stdout };
    };
    expect(run("git log -- a.ts").verbs).toEqual(["_history-priorities"]);
    expect(run("git blame a.ts").verbs).toEqual(["_history-priorities"]);
    expect(run("git -C /w log --oneline -- a.ts").verbs).toEqual(["_history-priorities"]);
    expect(run("ls").verbs).toEqual([]);
    expect(run("cat ~/github/blog/login.md").verbs).toEqual([]);
    // Only the command is screened: "commit" in the session's cwd does not turn a history read into a commit.
    expect(run("git log -- a.ts", "/src/commit-tools").verbs).toEqual(["_history-priorities"]);
    // A commit gets its trailer, even when its message says "log".
    for (const commit of ["git commit -m x", `git commit -m "fix log parsing"`]) {
      const r = run(commit);
      expect(r.verbs).toEqual(["_session-trailer"]);
      expect(r.stdout).toBe('{"rewritten":true}\n');
    }
    // A history read that mentions "commit" tries the trailer, which rewrites nothing, then reads history.
    for (const read of ["git log --grep commit -- a.ts", "git log -- src/commitMessage.ts", "git blame src/commitMessage.ts", "git log -p -- a.ts | grep -i commit"]) {
      expect(run(read).verbs).toEqual(["_session-trailer", "_history-priorities"]);
    }
  });
});
