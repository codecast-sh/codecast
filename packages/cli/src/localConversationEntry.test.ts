import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { localConversationEntry } from "./localConversationMap.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

// The machine's own record of which conversation a session id synced into (conversations.json), read the strict way the cleanup of a deleted
// temporary session needs: a missing file or entry is "none", a file that cannot be read is "unreadable", and the two are never mixed up.
const isolated = isolateCodecastDir("local-conversation-entry-");
afterAll(() => isolated.restore());
const file = () => path.join(isolated.dir, "conversations.json");
beforeEach(() => fs.rmSync(file(), { force: true, recursive: true }));

describe("localConversationEntry", () => {
  test("the conversation an id synced into", () => {
    fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-1", "id-b": "conv-2" }));
    expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-1" });
    expect(localConversationEntry("id-b")).toEqual({ conversation: "conv-2" });
  });

  test("an id the record does not name, and a missing record, are no entry", () => {
    expect(localConversationEntry("id-a")).toEqual({ conversation: null });
    fs.writeFileSync(file(), JSON.stringify({ "id-b": "conv-2" }));
    expect(localConversationEntry("id-a")).toEqual({ conversation: null });
    // Not a map key of the object itself: a name like "constructor" is no entry.
    expect(localConversationEntry("constructor")).toEqual({ conversation: null });
    expect(localConversationEntry("__proto__")).toEqual({ conversation: null });
  });

  test("a record that cannot be parsed, is not a map, or is not a file is unreadable, never an empty answer", () => {
    fs.writeFileSync(file(), "{ not json");
    expect(localConversationEntry("id-a")).toBe("unreadable");
    fs.writeFileSync(file(), "[]");
    expect(localConversationEntry("id-a")).toBe("unreadable");
    fs.writeFileSync(file(), "null");
    expect(localConversationEntry("id-a")).toBe("unreadable");
    fs.rmSync(file(), { force: true });
    fs.mkdirSync(file());
    expect(localConversationEntry("id-a")).toBe("unreadable");
  });

  test("an entry that is not a conversation id is no entry", () => {
    fs.writeFileSync(file(), JSON.stringify({ "id-a": { conversation: "conv-1" }, "id-b": "", "id-c": 7 }));
    for (const id of ["id-a", "id-b", "id-c"]) expect(localConversationEntry(id)).toEqual({ conversation: null });
  });

  test("a change to the file is read again, not served from the held parse", () => {
    fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-1" }));
    expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-1" });
    fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-2", "extra": "padding to change the size" }));
    expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-2" });
    fs.writeFileSync(file(), "broken");
    expect(localConversationEntry("id-a")).toBe("unreadable");
  });

  test("two saves of the same size within one clock tick are both seen: nothing stale is served", () => {
    for (let i = 0; i < 300; i++) {
      fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-T" }));
      expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-T" });
      fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-K" }));
      fs.utimesSync(file(), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
      expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-K" });
      fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-T" }));
      fs.utimesSync(file(), new Date(1_700_000_000_000), new Date(1_700_000_000_000));
      expect(localConversationEntry("id-a")).toEqual({ conversation: "conv-T" });
    }
  });

  test.skipIf(process.getuid?.() === 0)("a record that cannot even be looked at (the folder above it cannot be searched) is unreadable, not missing", () => {
    fs.writeFileSync(file(), JSON.stringify({ "id-a": "conv-1" }));
    fs.chmodSync(isolated.dir, 0o000);
    try {
      expect(localConversationEntry("id-a")).toBe("unreadable");
    } finally {
      fs.chmodSync(isolated.dir, 0o700);
    }
  });
});
