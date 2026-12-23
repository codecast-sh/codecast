// Who works in a tree decides whether it is released, so a failed read must never look like nobody. Macs read with
// lsof and Linux with /proc; the lsof half runs here on every machine, against a stand-in lsof (ct-117206).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readProcessCwdEntries, readProcessCwds } from "./land/scan.js";
import { processesIn } from "./lineTrialBranch.js";
import { procCwds, procReading } from "./processCwds.js";

describe("read with lsof, as on a Mac", () => {
  const { available } = procReading;
  const PATH = process.env.PATH;
  let bin: string;
  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), "fake-lsof-"));
    procReading.available = () => false;
    process.env.PATH = `${bin}:${PATH}`;
  });
  afterEach(() => {
    procReading.available = available;
    process.env.PATH = PATH;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const lsof = (script: string) => fs.writeFileSync(path.join(bin, "lsof"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const listing = `printf 'p11\\ncsh\\nfcwd\\nn/t/tree/sub\\np12\\ncvim\\nfcwd\\nn/t/tree-2\\np13\\ncnode\\nfcwd\\nn/t/tree\\n'`;

  test("each process is read with its directory, and the ones in a tree are named", async () => {
    // lsof exits 1 when some process could not be read, with the rest on stdout.
    for (const exit of ["", "; exit 1"]) {
      lsof(listing + exit);
      expect(await readProcessCwdEntries()).toEqual([{ pid: 11, cwd: "/t/tree/sub" }, { pid: 12, cwd: "/t/tree-2" }, { pid: 13, cwd: "/t/tree" }]);
      expect(processesIn("/t/tree")).toEqual([{ pid: 11, command: "sh" }, { pid: 13, command: "node" }]);
    }
  });

  test("one that printed nothing or was cut off is a failed read, never an empty tree", async () => {
    for (const script of ["exit 0", "exit 1", "kill -9 $$"]) {
      lsof(script);
      expect(await readProcessCwds()).toBeNull();
      expect(() => processesIn("/t/tree")).toThrow("Could not read which processes sit in /t/tree");
    }
    lsof(`${listing}; kill -9 $$`);
    expect(await readProcessCwds()).toBeNull();
    expect(() => processesIn("/t/tree")).toThrow("Could not read which processes sit in /t/tree");
  });
});

test.skipIf(process.platform !== "linux")("read from /proc, this process is there with its directory", () => {
  expect(procCwds()!.find((p) => p.pid === process.pid)?.cwd).toBe(fs.realpathSync(process.cwd()));
});
