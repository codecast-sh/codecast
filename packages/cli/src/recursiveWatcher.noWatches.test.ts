// What a watcher does on a machine that refuses it every file watch.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RecursiveWatcher } from "./recursiveWatcher.js";
import { TranscriptDirWatcher, transcriptDirWatcherConfig } from "./transcriptDirWatcher.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rw-no-watches-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Every watch refused, as on a machine whose inotify instances are all in use. chokidar opens through fs.watch too.
function fullMachine() {
  const open = fs.watch, state = { full: true, refused: 0 };
  const spy = spyOn(fs, "watch").mockImplementation(((...args: Parameters<typeof open>) => {
    if (!state.full) return open(...args);
    state.refused++;
    throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
  }) as typeof fs.watch);
  cleanups.push(() => spy.mockRestore());
  return state;
}

describe("RecursiveWatcher with no inotify instance left", () => {
  test("it reports once, finds changes by walking, and watches again once one is free", async () => {
    const root = tmpRoot();
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(root, `${i}.jsonl`), "{}\n");
    const machine = fullMachine();
    const errors: string[] = [], existing: number[] = [], events: string[] = [];
    let ready = 0;
    const watcher = new RecursiveWatcher({
      mode: "chokidar", path: root, filter: (rel) => rel.endsWith(".jsonl"), debounceMs: 40, retryFirstMs: 20,
      callback: (file, type) => events.push(`${type} ${path.basename(file)}`), onExisting: (files) => { existing.push(files.length); },
    });
    cleanups.push(() => watcher.stop());
    watcher.on("error", (err) => errors.push(err.message));
    watcher.on("ready", () => ready++);
    watcher.start();
    await watcher.whenPrimed();

    fs.mkdirSync(path.join(root, "later"));
    fs.writeFileSync(path.join(root, "later", "new.jsonl"), "{}\n");
    fs.appendFileSync(path.join(root, "3.jsonl"), "{}\n");
    await pollUntil(() => events.length >= 2, "the walk finds both changes");
    const refused = machine.refused;
    await pollUntil(() => machine.refused >= refused + 2, "two more refused tries");
    // Each change once, and nothing for the files that stayed as they were.
    expect(events.sort()).toEqual(["add new.jsonl", "change 3.jsonl"]);
    expect({ errors, ready, watching: watcher.isWatching, existing }).toEqual({ errors: [expect.stringContaining("max_user_instances")], ready: 0, watching: false, existing: [20] });

    events.length = 0;
    machine.full = false;
    fs.appendFileSync(path.join(root, "4.jsonl"), "{}\n"); // between the last walk and the new watch
    await pollUntil(() => ready === 1, "the watch is open again");
    expect(events).toContain("change 4.jsonl");
    fs.appendFileSync(path.join(root, "later", "new.jsonl"), "{}\n");
    await pollUntil(() => events.includes("change new.jsonl"), "a live change reaches the callback");
    expect({ errors: errors.length, watching: watcher.isWatching, existing }).toEqual({ errors: 1, watching: true, existing: [20] });
  }, 30_000);

  test("a client with no other check still gets its transcripts while no watch can be opened", async () => {
    const root = tmpRoot();
    const machine = fullMachine();
    const seen: string[] = [];
    const watcher = new TranscriptDirWatcher({ ...transcriptDirWatcherConfig("pi"), basePath: root, retryFirstMs: 20 });
    cleanups.push(() => watcher.stop());
    watcher.on("error", () => {});
    watcher.on("session", (event) => { seen.push(path.basename(event.filePath)); });
    await watcher.start();
    const dir = path.join(root, "--made-up--");
    fs.mkdirSync(dir);
    const file = path.join(dir, "2026-12-26T10-00-00-000Z_7d0c3f2e-1111-4222-8333-94fb0c1d2e42.jsonl");
    fs.writeFileSync(file, "{}\n");
    await pollUntil(() => seen.length === 1, "the new transcript is seen");
    fs.appendFileSync(file, "{}\n");
    await pollUntil(() => seen.length === 2, "its growth is seen");
    expect(machine.full && machine.refused > 0).toBe(true);
  }, 30_000);

  test("a stopped watcher does not come back from its retry", async () => {
    const root = tmpRoot();
    const machine = fullMachine();
    const events: string[] = [];
    const watcher = new RecursiveWatcher({ mode: "chokidar", path: root, filter: () => true, callback: (file) => events.push(file), retryFirstMs: 20 });
    cleanups.push(() => watcher.stop());
    watcher.on("error", () => {});
    watcher.start();
    await watcher.whenPrimed();
    await pollUntil(() => machine.refused >= 3, "a retry");
    watcher.stop();
    const refused = machine.refused;
    fs.writeFileSync(path.join(root, "a.jsonl"), "{}\n");
    await new Promise((r) => setTimeout(r, 200));
    expect({ tries: machine.refused - refused, events, watching: watcher.isWatching }).toEqual({ tries: 0, events: [], watching: false });
  });
});
