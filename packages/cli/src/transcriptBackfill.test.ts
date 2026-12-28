import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { registerTranscriptDirWatcher } from "./daemon.js";
import { TranscriptDirWatcher, transcriptDirWatcherConfig } from "./transcriptDirWatcher.js";

test("a slow startup scan leaves room for a new Codex transcript and drains every file", async () => {
  const root = mkdtempSync(join(tmpdir(), "codex-backfill-"));
  const add = () => {
    const file = join(root, randomUUID() + ".jsonl");
    writeFileSync(file, "{}\n");
    return file;
  };
  const history = new Set(Array.from({ length: 40 }, add));
  const seen = new Set<string>();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<void>();
  const watcher = new TranscriptDirWatcher(transcriptDirWatcherConfig("codex", root));
  const release = registerTranscriptDirWatcher(watcher, "Codex", async ({ filePath }) => {
    if (!history.has(filePath)) return live.resolve();
    seen.add(filePath);
    started.resolve();
    await gate.promise;
    if (seen.size === history.size) drained.resolve();
  }, []);
  try {
    await started.promise;
    add();
    await live.promise;
    expect(seen.size).toBeLessThanOrEqual(2);
    gate.resolve();
    await drained.promise;
    expect(seen).toEqual(history);
  } finally {
    gate.resolve();
    watcher.stop();
    release();
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);
