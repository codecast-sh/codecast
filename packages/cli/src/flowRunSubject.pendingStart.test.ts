import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pendingStart } from "./flowRunSubject.js";

// A `cast flow run` whose start fails after it made the change's task keeps that task for the retry, so a retry files
// no second task (ct-111636: four empty copies of one change's task in one night).

let dir: string;
let saved: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-start-"));
  saved = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = saved;
});

const tasks = (rows: Record<string, string>) => ({
  cliPost: async (route: string, body: any) => {
    expect(route).toBe("/cli/work/get");
    return rows[body.short_id] ? { short_id: body.short_id, status: rows[body.short_id] } : null;
  },
});

describe("pendingStart", () => {
  test("a failed start's task is the retry's task, for the same checkout, flow and subject only", async () => {
    const file = pendingStart.file("/repo", "change", "session:abc");
    pendingStart.remember(file, "ct-7");
    expect(await pendingStart.open(file, tasks({ "ct-7": "open" }) as never)).toBe("ct-7");
    expect(await pendingStart.open(file, tasks({ "ct-7": "in_progress" }) as never)).toBe("ct-7");
    for (const other of [pendingStart.file("/repo", "change", "session:def"), pendingStart.file("/repo", "deploy", "session:abc"), pendingStart.file("/other", "change", "session:abc")]) {
      expect(other).not.toBe(file);
      expect(await pendingStart.open(other, tasks({ "ct-7": "open" }) as never)).toBeUndefined();
    }
  });

  test("a run that started forgets it, so the next change of the subject gets its own task", async () => {
    const file = pendingStart.file("/repo", "change", "branch:feat");
    pendingStart.remember(file, "ct-7");
    pendingStart.forget(file);
    expect(await pendingStart.open(file, tasks({ "ct-7": "open" }) as never)).toBeUndefined();
  });

  test("a task closed since is not reused, and the note goes", async () => {
    for (const status of ["done", "dropped"]) {
      const file = pendingStart.file("/repo", "change", `checkout-${status}`);
      pendingStart.remember(file, "ct-7");
      expect(await pendingStart.open(file, tasks({ "ct-7": status }) as never)).toBeUndefined();
      expect(fs.existsSync(file)).toBe(false);
    }
  });
});
