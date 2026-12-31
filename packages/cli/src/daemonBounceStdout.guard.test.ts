// An automatic update bounces the daemon inside whatever command the person
// ran, and that command's stdout may be captured: a `cast brief` saved with
// `> file` kept "Daemon stopped" and "Daemon started" at its top (jx7cprdg).
// So the bounce sends the stop's and start's notes to stderr.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
const start = source.indexOf("function bounceDaemonIfBuildChanged(");
const bounce = source.slice(start, source.indexOf("\n}\n", start));

describe("the daemon bounce after an update keeps stdout clean", () => {
  test("stdout points at stderr across the stop and start, and is put back after", () => {
    expect(start).toBeGreaterThan(-1);
    const redirect = bounce.indexOf("console.log = console.error;");
    expect(redirect).toBeGreaterThan(-1);
    expect(redirect).toBeLessThan(bounce.indexOf("stopOutdatedDaemon(previous, installedAt);"));
    expect(bounce.indexOf("console.log = log;")).toBeGreaterThan(bounce.indexOf("startDaemon({ afterStop: true });"));
  });
});
