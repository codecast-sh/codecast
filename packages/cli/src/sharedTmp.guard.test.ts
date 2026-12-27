import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

// Every account on a machine shares /tmp, so a file this CLI writes at a fixed
// name there can be read, or put there first, by another one. Scratch files go
// through agentTempDir (tempFiles.ts) or a mkdtemp folder.
const ALLOWED: Record<string, string> = {
  "browser/hostScreen.ts": "where X keeps its display sockets",
  "browser/cliEngine.ts": "a person's own output path, in help text",
  "index.ts": "a person's own output path, in help text",
  "doctorClients.ts": "a sample working directory inside a transcript, never written",
  "localData.ts": "a list of system folders to recognise",
  "sim/pool.ts": "simulator locks are one pool for the whole machine",
  "workspace/backends/e2b.ts": "inside a sandbox with one user",
  "lineTry.ts": "a dry run's folder, the one place its sandbox opens",
  "envCases.ts": "finds its own mkdtemp folders again, to remove them",
  "ciRun/command.ts": "a person's own run outside the sandbox, whose folder is printed for them to open",
  "workflow/runDirs.ts": "run files of a folder that is in no repository, found again by this path",
  "workflow/stationReexec.ts": "a mark that holds a process id, named by process and time",
  "sim/watch.ts": "macOS only, where a login's temp folder is its own; named by process and time",
  "computer/screenshotFile.ts": "macOS only, where a login's temp folder is its own",
  "workspace/heldRoom.ts": "measures the two folders above, writes nothing",
};
// A path that starts a string, or one a shell command writes, removes or reads.
const joined = /\bjoin\([^;]*\btmpdir\(\)|\$\{(?:os\.)?tmpdir\(\)\}|\btmpdir\(\) \+/;
/** A folder made for this call, or a name nobody can guess. */
const own = /\bmkdtemp|\brandom(?:UUID|Bytes)\b/;
const literal = /["'`]\/tmp\/|(?:>|\b(?:cat|cd|cp|install|mkdir|mv|rm|tail|tar|tee|touch)\b[^"'`;|&]*|-\w*[oOC]) ?\/tmp\//;

test("no source names a fixed path in the shared /tmp", () => {
  const found = new Set<string>();
  for (const file of fs.readdirSync(import.meta.dir, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || /\.test\.ts$|(^|\/)(test-helpers|fixtures|node_modules)\//.test(file)) continue;
    const code = fs.readFileSync(path.join(import.meta.dir, file), "utf8").split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    if (code.some((l) => literal.test(l) || (joined.test(l) && !own.test(l)))) found.add(file);
  }
  expect([...found].filter((f) => !ALLOWED[f])).toEqual([]);
  // A reason whose file no longer needs it goes.
  expect(Object.keys(ALLOWED).filter((f) => !found.has(f))).toEqual([]);
});
