import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isTranscriptFileInSyncScope,
  performReconciliation,
} from "./reconciliation.js";
import { TEST_SCRATCH_DIRNAME } from "./syncScope.js";
import type { Config } from "./config/types.js";

// Regression for the phantom "stuck syncs … last sync 20618 days ago" alarm.
//
// The sync loop refuses to sync any project carrying the test-scratch marker
// (isProjectAllowedToSync → false). Reconciliation, however, used to scan ALL of
// ~/.claude/projects with no such filter: it found these never-synced test
// transcripts, asked the backend "do you have them?", got "no" (correctly), flagged
// them `missing_backend`, and "repaired" them by writing a lastSyncedPosition:0
// ledger entry to force a re-sync the sync loop will never perform. That zero
// entry (lastSyncedAt:0) then surfaced forever as a stuck sync, its epoch-0
// timestamp formatting as "20618 days ago".
//
// The fix: reconciliation honors the SAME scope rule as the sync loop. A
// test-scratch transcript must never be queried against the backend, and so can
// never become a discrepancy (and thus never a zombie ledger entry).
describe("reconciliation honors the sync-scope rule (skips test-scratch transcripts)", () => {
  const uuid = (n: string) => `${n}1111111-2222-4333-8444-555555555555`;

  test("a test-scratch transcript is neither queried nor flagged; a normal one is", async () => {
    const realHome = process.env.HOME;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-reconcile-scope-"));
    const projects = path.join(tmpHome, ".claude", "projects");

    // Normal project: must be reconciled.
    const normalDir = path.join(projects, "-Users-someone-src-app");
    const normalSid = uuid("a");
    // Scratch project: carries the marker → must be skipped, exactly like the
    // real ~/.claude/projects/-private-var-folders-…-codecasttestscratch-… dirs.
    const scratchDir = path.join(projects, `-private-var-folders-T-${TEST_SCRATCH_DIRNAME}-inject-clear-1-2`);
    const scratchSid = uuid("b");

    fs.mkdirSync(normalDir, { recursive: true });
    fs.mkdirSync(scratchDir, { recursive: true });
    const line = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n";
    fs.writeFileSync(path.join(normalDir, `${normalSid}.jsonl`), line);
    fs.writeFileSync(path.join(scratchDir, `${scratchSid}.jsonl`), line);

    // Fake backend: capture which session ids reconciliation asks about, return
    // "nothing found" for all of them (the condition that triggered the bug).
    let queried: string[] = [];
    const fakeSyncService = {
      async getMessageCountsForReconciliation(sessionIds: string[]) {
        queried = sessionIds;
        return [];
      },
    } as any;

    try {
      process.env.HOME = tmpHome;
      const result = await performReconciliation(fakeSyncService, () => {}, {}, 50);

      // The normal transcript was scanned, queried, and (backend empty) flagged.
      expect(queried).toContain(normalSid);
      expect(result.discrepancies.some(d => d.sessionId === normalSid)).toBe(true);

      // The scratch transcript was skipped before the backend query, so it can
      // never become a discrepancy — and therefore never a zombie ledger entry.
      expect(queried).not.toContain(scratchSid);
      expect(result.discrepancies.some(d => d.sessionId === scratchSid)).toBe(false);
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("selected mode queries only transcripts whose recorded cwd is selected", async () => {
    const realHome = process.env.HOME;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-reconcile-selected-"));
    const projects = path.join(tmpHome, ".claude", "projects");
    const selectedRoot = path.join(tmpHome, "selected");
    const excludedRoot = path.join(tmpHome, "excluded");
    const selectedDir = path.join(projects, "-selected");
    const excludedDir = path.join(projects, "-excluded");
    const selectedSid = uuid("c");
    const excludedSid = uuid("d");

    fs.mkdirSync(selectedRoot, { recursive: true });
    fs.mkdirSync(excludedRoot, { recursive: true });
    fs.mkdirSync(selectedDir, { recursive: true });
    fs.mkdirSync(excludedDir, { recursive: true });
    const transcript = (cwd: string) => JSON.stringify({
      type: "user",
      cwd,
      sessionId: "session",
      message: { role: "user", content: "hi" },
    }) + "\n";
    const selectedFile = path.join(selectedDir, `${selectedSid}.jsonl`);
    const excludedFile = path.join(excludedDir, `${excludedSid}.jsonl`);
    fs.writeFileSync(selectedFile, transcript(selectedRoot));
    fs.writeFileSync(excludedFile, transcript(excludedRoot));

    const config = {
      sync_mode: "selected",
      sync_projects: [selectedRoot],
    } as Config;
    let queried: string[] = [];
    const fakeSyncService = {
      async getMessageCountsForReconciliation(sessionIds: string[]) {
        queried = sessionIds;
        return [];
      },
    } as any;

    try {
      process.env.HOME = tmpHome;
      expect(isTranscriptFileInSyncScope(selectedFile, config)).toBe(true);
      expect(isTranscriptFileInSyncScope(excludedFile, config)).toBe(false);

      const result = await performReconciliation(
        fakeSyncService,
        () => {},
        {},
        50,
        config,
      );
      expect(queried).toEqual([selectedSid]);
      expect(result.discrepancies.map((d) => d.sessionId)).toEqual([selectedSid]);
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

// A session the server refuses for good (its owner deleted it on the web, or it
// moved to another account) has no conversation row. Read as `missing_backend`,
// repairDiscrepancies reset its position to 0 every pass and the daemon re-read
// the whole transcript into the same refusal (~200 refused creates an hour from
// one user's 17 deleted sessions, 2026-12-01).
describe("reconciliation leaves refused sessions alone", () => {
  test("a refused session is checked but never flagged for repair", async () => {
    const realHome = process.env.HOME;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-reconcile-refused-"));
    const dir = path.join(tmpHome, ".claude", "projects", "-Users-someone-src-app");
    const deletedSid = "e1111111-2222-4333-8444-555555555555";
    const movedSid = "f1111111-2222-4333-8444-555555555555";
    const missingSid = "a2111111-2222-4333-8444-555555555555";
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n";
    for (const sid of [deletedSid, movedSid, missingSid]) fs.writeFileSync(path.join(dir, `${sid}.jsonl`), line);

    const fakeSyncService = {
      async getMessageCountsForReconciliation() {
        return [
          { session_id: deletedSid, conversation_id: "", message_count: 0, updated_at: 0, refused: "deleted" },
          { session_id: movedSid, conversation_id: "", message_count: 0, updated_at: 0, refused: "moved" },
        ];
      },
    } as any;

    try {
      process.env.HOME = tmpHome;
      const result = await performReconciliation(fakeSyncService, () => {}, {}, 50);
      expect(result.checked).toBe(3);
      expect(result.discrepancies.map((d) => d.sessionId)).toEqual([missingSid]);
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test("a session the caller's server may not be asked about is never queried", async () => {
    const realHome = process.env.HOME;
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cc-reconcile-server-"));
    const dirOf = (name: string) => path.join(tmpHome, ".claude", "projects", name);
    const uuid = (n: string) => `${n}1111111-2222-4333-8444-555555555555`;
    const homeSid = uuid("a");
    const otherSid = uuid("b");
    const line = JSON.stringify({ type: "user", cwd: "/srv/work/app", message: { role: "user", content: "hi" } }) + "\n";
    fs.mkdirSync(dirOf("-home-app"), { recursive: true });
    fs.mkdirSync(dirOf("-srv-work-app"), { recursive: true });
    fs.writeFileSync(path.join(dirOf("-home-app"), `${homeSid}.jsonl`), line.replace("/srv/work/app", "/home/app"));
    fs.writeFileSync(path.join(dirOf("-srv-work-app"), `${otherSid}.jsonl`), line);
    let queried: string[] = [];
    const fake = { async getMessageCountsForReconciliation(ids: string[]) { queried = ids; return []; } } as any;
    try {
      process.env.HOME = tmpHome;
      const everything = await performReconciliation(fake, () => {}, {}, 50);
      expect(queried.sort()).toEqual([homeSid, otherSid].sort());
      expect(everything.discrepancies.length).toBe(2);
      const result = await performReconciliation(fake, () => {}, {}, 50, undefined, (_sessionId, cwd) => !cwd?.startsWith("/srv/work"));
      expect(queried).toEqual([homeSid]);
      expect(result.discrepancies.map((d) => d.sessionId)).toEqual([homeSid]);
    } finally {
      process.env.HOME = realHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
