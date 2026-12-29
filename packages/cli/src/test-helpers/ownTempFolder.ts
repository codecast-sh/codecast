/**
 * A temp folder of the test file's own. Some clean-ups sweep os.tmpdir() by name, and a test runs them without this
 * machine's never-touch list, so in the shared folder they would delete what other runs left there.
 */

import { afterAll, beforeAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function ownTempFolder(): void {
  let dir = "";
  let before: string | undefined;
  beforeAll(() => {
    before = process.env.TMPDIR;
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-")));
    process.env.TMPDIR = dir;
  });
  afterAll(() => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
