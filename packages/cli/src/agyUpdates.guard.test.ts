// Every place that can start agy (the Antigravity CLI) takes its environment from agyUpdates.ts, so a held host never
// gets a new copy of it. agyUpdates.test.ts shows what each of those places passes on.
//
// When this fails on your code: start child processes through proc.ts; type a launch line with agentEnvScrub() in front;
// put AGY_NO_UPDATES_SH at the head of a script that runs on another machine. Then list the place here.

import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { codeLines } from "./test-helpers/sourceRegion.js";

const SRC = import.meta.dir;
const SKIP = /\.test\.tsx?$|\.testkit\.ts$|(^|\/)(test-helpers|fixtures|testing|bench)\//;
const sources = fs.readdirSync(SRC, { recursive: true, encoding: "utf-8" })
  .map((f) => f.replaceAll("\\", "/"))
  .filter((f) => /\.tsx?$/.test(f) && !SKIP.test(f))
  .sort() // the disk's own order differs between machines
  .map((file) => ({ file, code: codeLines(fs.readFileSync(path.join(SRC, file), "utf-8")).map((l) => l.line) }));
const code = (file: string) => sources.find((s) => s.file === file)!.code;
const where = (re: RegExp) => sources.flatMap(({ file, code }) => code.filter((l) => re.test(l)).map((l) => `${file}: ${l.trim()}`));

/** Starts a child process without proc.ts. */
const BARE = /(?:from|require\(|import\()\s*["'](?:node:)?child_process["']|\bBun\.spawn(?:Sync)?\(|\bBun\.\$/;
/** Names agy, or a table it stands in. */
const AGY = /["'`\s/]agy["'`\s]|\blaunchBinary\b|\blocalAgentClient\b|\bLOCAL_AGENT_CLIENTS\b|\bAGENT_CLIENTS\b|\bINSTALLABLE_CLIENTS\b|\bbuildNonClaudeResumeCommand\b/;

test("a file that starts processes without proc.ts has nothing to do with agy", () => {
  const bare = sources.filter((s) => s.file !== "proc.ts" && s.code.some((l) => BARE.test(l)));
  expect(bare.length).toBeGreaterThan(0);
  expect(bare.filter((s) => s.code.some((l) => AGY.test(l))).map((s) => s.file)).toEqual([]);
});

test("every call proc.ts makes passes through childArgs", () => {
  const lines = code("proc.ts");
  expect(lines.filter((l) => /\.\.\.withWindowsHide\(/.test(l))).toEqual([]);
  expect(lines.filter((l) => /\.\.\.childArgs\(/.test(l)).length).toBe(3);
  // Each exported starter is one of the wrapped ones.
  expect(lines.filter((l) => /^export const .*typeof cp\./.test(l)).filter((l) => !/\bwrap(?:Sync)?\(/.test(l))).toEqual([]);
});

test("every launch line typed into a pane is built with agentEnvScrub() or agyEnvWords()", () => {
  // The four panes the service types an agent into: a start, a resume or fork, a blank start, a managed start.
  // The pane and the line only: what else a call takes says nothing about agy.
  const typed = where(/\btypeIntoPane\(/).filter((l) => !l.includes("async function")).map((l) => l.replace(/^(.*?: ).*\btypeIntoPane\(([^,]+), (\w+)\b.*$/, "$1$2, $3"));
  expect(typed).toEqual([
    "daemon.ts: tmuxSession, cmdText",
    "daemon.ts: tmuxSession, launchLine",
    "daemon.ts: tmuxSession, cmdText",
    "daemon.ts: `${tmuxSession}:0.0`, command",
  ]);
  const daemon = code("daemon.ts");
  expect(daemon.filter((l) => /\bagentEnvScrub\(\)/.test(l)).length).toBe(3);
  expect(daemon.filter((l) => /"CLAUDE_CODE_ENTRYPOINT",.*\.\.\.agyEnvWords\(\)/.test(l)).length).toBe(1);
  // The kept constant holds what was true when the process started.
  expect(where(/\bAGENT_ENV_SCRUB\b/)).toEqual([
    "agentEnv.ts: export const AGENT_ENV_SCRUB = agentEnvScrub();",
    'daemon.ts: export { AGENT_ENV_SCRUB, AGENT_SCRUBBED_ENV_VARS } from "./agentEnv.js";',
  ]);
});

test("a script that installs or probes the agent CLIs on another machine turns agy's updates off first", () => {
  const scripts = sources.filter((s) => s.file !== "remote/agentAuth.ts" && s.code.some((l) => /\$\{\s*INSTALLABLE_CLIENTS\b|\bof INSTALLABLE_CLIENTS\b|= INSTALLABLE_CLIENTS\./.test(l)));
  expect(scripts.map((s) => s.file).sort()).toEqual(["browser/provisionAgents.ts", "cloud/hostTools.ts"]);
  for (const s of scripts) expect(s.code.some((l) => l.includes("${AGY_NO_UPDATES_SH}"))).toBe(true);
  expect(where(/antigravity\.google\/cli\/install/).length).toBe(1);
});
