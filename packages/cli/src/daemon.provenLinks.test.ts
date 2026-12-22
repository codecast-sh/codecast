import { expect, setDefaultTimeout, test } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "./proc.js";

// The suite in daemon.provenLinks.suite.ts runs the real daemon against a started-sessions.json it writes first. The daemon reads that file once,
// when it is first imported, and `bun test ./src/` loads every file into one process in which another file has usually imported it already. So the
// suite runs in a process of its own, and this file reports what it printed.
setDefaultTimeout(180_000);
test("the daemon's proven links, in a process of their own", () => {
  const suite = fileURLToPath(new URL("./daemon.provenLinks.suite.ts", import.meta.url));
  const cli = path.dirname(path.dirname(suite));
  try {
    execFileSync(process.execPath, ["test", suite], { cwd: cli, encoding: "utf-8", stdio: "pipe", timeout: 170_000 });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    throw new Error(`${e.stdout ?? ""}\n${e.stderr ?? ""}`);
  }
  expect(true).toBe(true);
});
