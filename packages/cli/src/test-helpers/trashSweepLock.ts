// The worktree trash sweep allows one background delete per user and
// filesystem, recorded in a lock file in the temp dir (workspace/trash.ts).
// Tests share that temp dir with each other and with any real codecast on the
// machine, so a slow fake rm in one test, or a real sweep, would hold the lock
// and silently stop another test's deletes. Every test run gets a lock dir of
// its own; a file that runs slow deletes gives each test a fresh one.
import { afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The variable stays set after the cleanup: a late sweep must not take the machine's real lock.
const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-test-trash-lock-"));
process.env.CODECAST_TRASH_SWEEP_LOCK_DIR = lockDir;
afterAll(() => fs.rmSync(lockDir, { recursive: true, force: true }));
