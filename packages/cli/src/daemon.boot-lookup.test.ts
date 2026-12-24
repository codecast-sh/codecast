import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { awaitRecentSessionFile, learnSessionFile, primeSessionFileIndexAtBoot, resetSessionFileIndexForTests } from "./daemon.js";

test("the watcher can deliver a known transcript before the boot walk finishes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cc-index-hit-"));
  const previous = process.env.HOME;
  process.env.HOME = home;
  resetSessionFileIndexForTests();
  const warm = primeSessionFileIndexAtBoot();
  try {
    const file = path.join(home, "live.jsonl");
    fs.writeFileSync(file, "{}\n");
    learnSessionFile("live", { path: file, agentType: "claude" });
    let finished = false;
    void warm.then(() => { finished = true; });
    const first = await awaitRecentSessionFile("live");
    expect(finished).toBe(false);
    expect(first?.path).toBe(file);
  } finally {
    await warm;
    process.env.HOME = previous;
    resetSessionFileIndexForTests();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
