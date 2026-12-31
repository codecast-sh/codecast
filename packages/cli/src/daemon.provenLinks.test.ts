import { expect, setDefaultTimeout, test } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "./proc.js";

// The suites run the real daemon against a started-sessions.json they write first, and daemon.gateImport.suite.ts replaces a module of it. The
// daemon reads that file once, when it is first imported, and `bun test ./src/` loads every file into one process in which another file has
// usually imported it already (and a replaced module would reach the files after it). So each suite runs in a process of its own, and this file
// reports what it printed.
setDefaultTimeout(180_000);
for (const name of ["daemon.provenLinks.suite.ts", "daemon.gateImport.suite.ts"]) {
  test(`${name}, in a process of its own`, () => {
    const suite = fileURLToPath(new URL(`./${name}`, import.meta.url));
    const cli = path.dirname(path.dirname(suite));
    try {
      execFileSync(process.execPath, ["test", suite], { cwd: cli, encoding: "utf-8", stdio: "pipe", timeout: 170_000 });
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      throw new Error(`${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    }
    expect(true).toBe(true);
  });
}
