// Import this BEFORE ./daemon.js: the daemon builds the PATH its child processes get when it loads, so the stand-in has to be
// on PATH by then. A sync pass runs `lsof -t -- <transcript>` to find the session's writer, and a real lsof walks every process
// on the machine: 0.2 s of waiting on a quiet one, 9 s on one that a few dozen busy processes share. That wait, not the sync,
// used up the five seconds a test gets. The stand-in finds no writer. `restorePath()` puts PATH back.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const previous = process.env.PATH;
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "no-file-writer-"));
fs.writeFileSync(path.join(bin, "lsof"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`;

export function restorePath(): void {
  process.env.PATH = previous;
  fs.rmSync(bin, { recursive: true, force: true });
}
