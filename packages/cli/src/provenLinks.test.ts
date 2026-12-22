import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { KEEP_MS, dropMovedLinks, flushProvenLinks, forgetProvenLink, provenLinkState, recordProvenLink, resetProvenLinks } from "./provenLinks.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

// The links this machine KNOWS (proven-links.json). An entry is written only where the daemon is certain, never blocks the link it is for, and
// everything not written down (no entry, another conversation, a file that cannot be read) leaves the files of a deleted session where they are.
const isolated = isolateCodecastDir("proven-links-");
afterAll(() => isolated.restore());
const file = () => path.join(isolated.dir, "proven-links.json");
beforeEach(() => {
  resetProvenLinks();
  fs.chmodSync(isolated.dir, 0o700);
  fs.rmSync(file(), { force: true, recursive: true });
});

describe("what is written down", () => {
  test("no file is none, an entry names the conversation it was made for, and another conversation's entry says nothing", () => {
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
    recordProvenLink("id-a", "conv-1");
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    expect(provenLinkState("id-a", "conv-2")).toBe("none");
    expect(provenLinkState("id-b", "conv-1")).toBe("none");
    expect(provenLinkState("constructor", "conv-1")).toBe("none");
  });

  test("the entry reaches the disk after a pause, atomically, and a restart reads it back", () => {
    recordProvenLink("id-a", "conv-1");
    expect(fs.existsSync(file())).toBe(false);
    flushProvenLinks();
    expect(Object.keys(JSON.parse(fs.readFileSync(file(), "utf-8")))).toEqual(["id-a"]);
    expect(fs.readdirSync(isolated.dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    resetProvenLinks();
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
  });

  test("a second link of the id to another conversation replaces the entry, and one for the same conversation changes nothing", () => {
    recordProvenLink("id-a", "conv-1", 1_000);
    recordProvenLink("id-a", "conv-1", 9_000);
    flushProvenLinks(9_000);
    expect(JSON.parse(fs.readFileSync(file(), "utf-8"))["id-a"].at).toBe(1_000);
    recordProvenLink("id-a", "conv-2");
    expect([provenLinkState("id-a", "conv-1"), provenLinkState("id-a", "conv-2")]).toEqual(["none", "proven"]);
  });

  test("nothing is read from conversations.json: a link it holds is not proof", () => {
    fs.writeFileSync(path.join(isolated.dir, "conversations.json"), JSON.stringify({ "id-a": "conv-1" }));
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
  });
});

describe("a file that cannot be read", () => {
  test("is unreadable, never none, for every kind of damage", () => {
    for (const text of ["{ not json", "", "[]", "null", "12", JSON.stringify({ "id-a": "conv-1" }), JSON.stringify({ "id-a": { conversation: "conv-1" } })]) {
      resetProvenLinks();
      fs.writeFileSync(file(), text);
      expect(provenLinkState("id-a", "conv-1"), text).toBe("unreadable");
    }
    resetProvenLinks();
    fs.rmSync(file());
    fs.mkdirSync(file());
    expect(provenLinkState("id-a", "conv-1")).toBe("unreadable");
  });

  test("a new link replaces a damaged file and is never refused for it: the entries it held are lost, so only their files stay", () => {
    fs.writeFileSync(file(), "{ not json");
    expect(() => recordProvenLink("id-a", "conv-1")).not.toThrow();
    flushProvenLinks();
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    expect(JSON.parse(fs.readFileSync(file(), "utf-8"))["id-a"].conversation).toBe("conv-1");
  });
});

describe("a write that fails", () => {
  test("costs only the entry: the call returns and throws nothing, and the file is kept later", () => {
    fs.chmodSync(isolated.dir, 0o500);
    try {
      expect(() => recordProvenLink("id-a", "conv-1")).not.toThrow();
      expect(() => flushProvenLinks()).not.toThrow();
    } finally {
      fs.chmodSync(isolated.dir, 0o700);
    }
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
    expect(fs.existsSync(file())).toBe(false);
  });
});

describe("an entry goes", () => {
  test("when the id is linked to another conversation, but not while the link is still being made", () => {
    recordProvenLink("id-a", "conv-1", 1_000_000);
    recordProvenLink("id-b", "conv-1", 1_000_000);
    recordProvenLink("id-c", "conv-1", 1_000_000);
    dropMovedLinks({ "id-a": "conv-2", "id-b": "conv-1" }, 1_000_000 + 10_000);
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    dropMovedLinks({ "id-a": "conv-2", "id-b": "conv-1" }, 1_000_000 + 5 * 60_000);
    expect([provenLinkState("id-a", "conv-1"), provenLinkState("id-b", "conv-1"), provenLinkState("id-c", "conv-1")]).toEqual(["none", "proven", "none"]);
  });

  test("when its files are dealt with", () => {
    recordProvenLink("id-a", "conv-1");
    forgetProvenLink("id-a");
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
  });

  test("when it is old, so the file holds only what can still be purged", () => {
    recordProvenLink("id-old", "conv-1", 1_000);
    recordProvenLink("id-new", "conv-1", 1_000 + KEEP_MS);
    flushProvenLinks(2_000 + KEEP_MS);
    expect(Object.keys(JSON.parse(fs.readFileSync(file(), "utf-8")))).toEqual(["id-new"]);
  });

  test("a save of conversations.json with a damaged record changes nothing", () => {
    fs.writeFileSync(file(), "{ not json");
    expect(() => dropMovedLinks({})).not.toThrow();
    expect(fs.readFileSync(file(), "utf-8")).toBe("{ not json");
  });
});
