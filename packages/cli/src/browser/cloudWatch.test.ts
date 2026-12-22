import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { cloudWatchEngine } from "./cloudWatch.js";
import { engineSessionKey, realSessionKey, withTabName } from "./engine.js";
import type { WatchEngine } from "./watchSource.js";

const owner = "env:84de7d35-42e2-4006-8fe1-f2d158919f88";
const base: WatchEngine = {
  resolveTab: () => ({ error: "no-tab" }),
  open: async () => { throw new Error("unexpected default browser"); },
};
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-watch-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function pin(destination: string, stamp: number, label?: string) {
  const key = realSessionKey(withTabName(engineSessionKey(owner), label, destination));
  const file = path.join(dir, key + ".target");
  fs.writeFileSync(file, JSON.stringify({ targetId: "714F6516" }));
  fs.utimesSync(file, stamp, stamp);
  return key;
}

test("watch follows the newest destination even when Chrome repeats a tab id", () => {
  const engine = cloudWatchEngine(base, dir);
  const host = pin("host", 1);
  expect(engine.resolveTab([owner])).toEqual({ tabId: `cloud:${host}:714F6516` });
  expect(engine.resolveTab(["env:someone-else"])).toEqual({ error: "no-tab" });
  const laptop = pin("link-48394", 2, "account-sign-in");
  expect(engine.resolveTab([owner])).toEqual({ tabId: `cloud:${laptop}:714F6516` });
  expect(engine.resolveTab([owner])).not.toEqual({ tabId: `cloud:${host}:714F6516` });
});

test("a stale watch cannot attach after its tab closed", async () => {
  const engine = cloudWatchEngine(base, dir);
  const key = pin("host", 1);
  const resolved = engine.resolveTab([owner]);
  if ("error" in resolved) throw new Error(resolved.error);
  fs.unlinkSync(path.join(dir, key + ".target"));
  await expect(engine.open(resolved.tabId, {} as never, {} as never)).rejects.toThrow("closed");
});
