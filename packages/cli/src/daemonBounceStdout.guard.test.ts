// An automatic update bounces the daemon inside whatever command the person
// ran, and that command's stdout may be captured: a `cast brief` saved with
// `> file` kept "Daemon stopped" and "Daemon started" at its top (jx7cprdg).
// So the bounce's stop and start write their notes to stderr.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");

function body(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf("\n}\n", start);
  return source.slice(start, end);
}

describe("the daemon bounce after an update keeps stdout clean", () => {
  test("it stops and starts the daemon with their notes on stderr", () => {
    const bounce = body("bounceDaemonIfBuildChanged");
    expect(bounce).toContain("stopDaemon({ stderr: true })");
    expect(bounce).toMatch(/startDaemon\(\{[^}]*stderr: true[^}]*\}\)/);
  });

  test("stop and start print nothing straight to stdout", () => {
    for (const name of ["stopDaemon", "startDaemon"]) {
      expect(body(name)).not.toMatch(/(?<![?:] )console\.log\(/);
    }
  });
});
