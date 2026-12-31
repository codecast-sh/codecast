// Every place that launches an agent session says what it does with the
// no-memory flag (LAUNCH_PATHS in noMemoryLaunch.ts). A new launch path that is
// not listed fails here, and so does a path listed as applying that never
// touches the flag.
import { describe, expect, test } from "bun:test";
import fs from "fs";
import path from "path";
import { LAUNCH_PATHS, type LaunchPath } from "./noMemoryLaunch.js";

// What starts an agent: the launch token a command line carries, the resume
// line's env, a Codex thread, the SDK host, the tmux agent pane, a spawn of an
// agent binary. A new way to start one adds its mark here.
const PRIMITIVES: RegExp[] = [
  /\blaunchTokenEnv\(/,
  /\bbuildResumeEnvPrefix\(/,
  /\.threadStart\(/,
  /\.threadResume\(/,
  /\.threadFork\(/,
  /\bclaudeSdkBackend\.start\(/,
  /\bspawnAgentTmux\(/,
  /\bspawn(?:Sync)?\(\s*"(?:claude|codex|opencode|grok|cursor-agent)"(?!, \["(?:auth|login)")/, // `claude auth login` and `codex login` start no agent
  /\bspawn(?:Sync)?\(\s*claudeBinary\(\)/,
  /\blaunchBinary\("claude"\)/,
  /\btmuxPaneCommand\(/, // the workflow runner's agent in a pane, whose "new-session" is on another line
  /\bargvOnLaunchAccount\(/, // a Claude argv put on the launch account, then spawned by its variable (the workflow runner's inline node)
  /"new-session"[^\n]*\b(?:claude|codex)\b/,
];

const SKIP = /(\.test\.ts|\.testkit\.ts|^test-helpers\/|^__fixtures__\/|^noMemoryLaunch\.ts$)/;

function sources(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".ts")) {
        const rel = path.relative(root, full);
        if (!SKIP.test(rel)) out.set(rel, fs.readFileSync(full, "utf-8"));
      }
    }
  };
  walk(root);
  return out;
}

const DECL = /^(?:export )?(?:async )?function\s+(\w+)|^  (?:public |private )?(?:async )?(\w+)\([^)]*\)[^{;]*\{\s*$/;

/** The function (or class method) a line sits in, by the nearest declaration above it. */
function enclosing(lines: string[], at: number): string | undefined {
  for (let i = at; i >= 0; i--) {
    const m = DECL.exec(lines[i]);
    if (m) return m[1] ?? m[2];
  }
  return undefined;
}

/** The text of a declared function: its line to the next declaration at the same depth. */
function body(lines: string[], fn: string): string | undefined {
  const start = lines.findIndex((l) => { const m = DECL.exec(l); return !!m && (m[1] ?? m[2]) === fn; });
  if (start < 0) return undefined;
  const indent = lines[start].match(/^ */)![0].length;
  const close = new RegExp(`^ {${indent}}\\};?\\s*$`);
  let end = start + 1;
  while (end < lines.length && !close.test(lines[end])) end++;
  return lines.slice(start, end + 1).join("\n");
}

const TOUCHES: Record<LaunchPath["decision"], RegExp | null> = {
  applies: /noMemory|NoMemory|WithoutMemory|memory\.(?:env|args|config|noMemory)|\bnm\b/,
  refuses: /fencedStartRefusal|guardStarts/,
  exempt: null,
};

export function launchPathProblems(files: Map<string, string>, registry: readonly LaunchPath[]): string[] {
  const problems: string[] = [];
  const found = new Map<string, number>();
  for (const [rel, text] of files) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line) || /\bfunction\s+\w+\(/.test(line)) return;
      if (!PRIMITIVES.some((p) => p.test(line))) return;
      const fn = enclosing(lines, i);
      if (!fn || !registry.some((r) => r.file === rel && r.fn === fn)) {
        problems.push(`${rel}:${i + 1} launches an agent in ${fn ?? "(no function)"}, which LAUNCH_PATHS does not list. Say what it does with the flag.`);
      } else {
        found.set(`${rel} ${fn}`, (found.get(`${rel} ${fn}`) ?? 0) + 1);
      }
    });
  }
  for (const r of registry) {
    const text = files.get(r.file);
    const lines = text?.split("\n");
    const b = lines ? body(lines, r.fn) : undefined;
    if (b === undefined) { problems.push(`LAUNCH_PATHS lists ${r.file} ${r.fn}, which is not there any more.`); continue; }
    const touch = TOUCHES[r.decision];
    if (touch && !touch.test(b)) problems.push(`${r.file} ${r.fn} is listed as ${r.decision} but never touches the flag.`);
    // The one decision of a listed function covers the launches it held when it was written: a new one added later is not covered by it.
    const now = found.get(`${r.file} ${r.fn}`) ?? 0;
    if (now !== r.launches) problems.push(`${r.file} ${r.fn} holds ${now} launches of an agent and LAUNCH_PATHS says ${r.launches}. Check that each one gets what the entry says (${r.decision}), then set launches to ${now}.`);
  }
  return problems;
}

describe("launch paths and the no-memory flag", () => {
  test("every place that launches an agent is listed, and a listed one touches the flag", () => {
    expect(launchPathProblems(sources(__dirname), LAUNCH_PATHS)).toEqual([]);
  });

  test("a launch that is not listed fails", () => {
    const files = new Map([["newHost.ts", "export async function startNewHost() {\n  await claudeSdkBackend.start(id, spec);\n}\n"]]);
    expect(launchPathProblems(files, [])[0]).toContain("newHost.ts:2");
  });

  test("a path listed as applying that never reads the flag fails", () => {
    const files = new Map([["newHost.ts", "export async function startNewHost() {\n  await claudeSdkBackend.start(id, spec);\n}\n"]]);
    const registry: LaunchPath[] = [{ file: "newHost.ts", fn: "startNewHost", decision: "applies", launches: 1, why: "x" }];
    expect(launchPathProblems(files, registry)).toEqual(["newHost.ts startNewHost is listed as applies but never touches the flag."]);
  });

  test("an entry for a function that is gone fails", () => {
    const registry: LaunchPath[] = [{ file: "gone.ts", fn: "startGone", decision: "exempt", launches: 0, why: "x" }];
    expect(launchPathProblems(new Map(), registry)[0]).toContain("not there any more");
  });

  // The review's case: a second launch added to a listed function that reads the flag for the first one only.
  test("a second launch in a listed function that ignores the flag fails", () => {
    const src = [
      "async function executeRemoteCommand() {",
      "  const nm = await gate();",
      "  await server.threadStart({ ...nm.config() });",
      "  // a new case added later:",
      "  await server.threadStart({ cwd });",
      "}",
    ].join("\n");
    const registry: LaunchPath[] = [{ file: "daemon.ts", fn: "executeRemoteCommand", decision: "applies", launches: 1, why: "x" }];
    const problems = launchPathProblems(new Map([["daemon.ts", src]]), registry);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("holds 2 launches");
    expect(problems[0]).toContain("Check that each one gets");
    expect(launchPathProblems(new Map([["daemon.ts", src]]), [{ ...registry[0], launches: 2 }])).toEqual([]);
  });

  test("an agent started by an argv variable is a launch too", () => {
    const src = "async function executeInline() {\n  const argv = argvOnLaunchAccount(args);\n  const result = spawnSync(argv[0], argv.slice(1), { cwd });\n}\n";
    expect(launchPathProblems(new Map([["workflow/inline.ts", src]]), [])[0]).toContain("workflow/inline.ts:2");
  });

  test("a spawn of grok, of cursor-agent, of the resolved claude binary or a launchBinary is a launch too", () => {
    for (const call of ['spawn("grok", args)', 'spawnSync("cursor-agent", args)', "spawn(claudeBinary(), args)", 'const bin = launchBinary("claude");']) {
      const src = `async function startIt() {\n  ${call};\n}\n`;
      expect(launchPathProblems(new Map([["host.ts", src]]), [])[0]).toContain("host.ts:2");
    }
  });
});
