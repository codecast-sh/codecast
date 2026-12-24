import * as fs from "node:fs";
import { descendantRows, snapshotProcessTable } from "../processTable.js";

/** Codex installs an app-server into its home, runs it past the pane's end, and
 *  has it download updates. End it and what it started, or each pane leaves one.
 *  Its command names the home's real path, so call this before `dir` is removed. */
export function killProgramsUnder(dir: string): void {
  const table = snapshotProcessTable();
  const homes = [dir, fs.realpathSync(dir)];
  for (const root of table.filter((row) => homes.some((home) => row.command.startsWith(`${home}/`)))) {
    for (const { pid } of [root, ...descendantRows(table, root.pid)]) try { process.kill(pid, "SIGKILL"); } catch {}
  }
}
