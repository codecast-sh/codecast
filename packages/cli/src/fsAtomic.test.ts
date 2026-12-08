import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AtomicFileWriter } from "./fsAtomic.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function scratch(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "fs-atomic-"));
  dirs.push(d);
  return d;
}

test("requests made while a write is in flight share one more write, of the newest state", async () => {
  const file = path.join(scratch(), "nested", "state.json");
  let state = 0;
  const reads: number[] = [];
  const writer = new AtomicFileWriter(file, () => { reads.push(state); return JSON.stringify({ state }); });
  const settled: number[] = [];
  const all: Promise<void>[] = [];
  for (let i = 1; i <= 50; i++) {
    state = i;
    all.push(writer.write().then(() => { settled.push(i); }));
  }
  expect(fs.existsSync(file)).toBe(false); // nothing waited for the disk
  await Promise.all(all);
  // The first write read the state as it started; the 49 requests made during it shared the second.
  expect(reads).toEqual([1, 50]);
  expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ state: 50 });
  expect(settled).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(fs.readdirSync(path.dirname(file))).toEqual(["state.json"]); // no temp file left behind
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test("a failed write rejects the requests it carried, and a later request writes again", async () => {
  const dir = scratch();
  const blocker = path.join(dir, "state");
  fs.writeFileSync(blocker, "a file where the directory should be");
  const writer = new AtomicFileWriter(path.join(blocker, "x.json"), () => "{}");
  await expect(writer.write({ sync: true })).rejects.toThrow();
  fs.rmSync(blocker);
  await writer.write({ sync: true });
  expect(fs.readFileSync(path.join(blocker, "x.json"), "utf8")).toBe("{}");
});
