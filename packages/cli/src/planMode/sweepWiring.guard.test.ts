// The startup sweep reads the conversation cache once and hands that snapshot to
// backfillPlanVersions. Before, every transcript the sweep met read the cache file
// again (a JSON parse of the whole file per transcript, thousands of times). The
// call lives inside main() and cannot be driven alone, so a source guard holds it.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const daemon = fs.readFileSync(path.join(SRC, "daemon.ts"), "utf8");
const versions = fs.readFileSync(path.join(SRC, "planMode", "versions.ts"), "utf8");

describe("plan sweep reads the conversation cache once", () => {
  const at = daemon.indexOf("backfillPlanVersions({");
  const call = daemon.slice(at, daemon.indexOf("})", at));

  test("the call hands over a snapshot, not a reader", () => {
    expect(at).toBeGreaterThan(-1);
    expect(call).not.toContain("readConversationCache");
    expect(call).toMatch(/conversationIdOf: \(id\) => (\w+)\[id\]/);
  });

  test("the snapshot is read once, right before the call", () => {
    const name = /conversationIdOf: \(id\) => (\w+)\[id\]/.exec(call)![1];
    const reads = daemon.split(`const ${name} = readConversationCache();`);
    expect(reads.length).toBe(2);
    expect(daemon.indexOf(`const ${name} = readConversationCache();`)).toBeLessThan(at);
    expect(at - daemon.indexOf(`const ${name} = readConversationCache();`)).toBeLessThan(200);
  });

  test("the sweep itself never reads the cache file", () => {
    expect(versions).not.toContain("readConversationCache");
    expect(versions).not.toContain("conversations.json");
  });
});
