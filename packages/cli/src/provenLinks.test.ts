import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { KEEP_MS, dropMovedLinks, flushProvenLinks, forgetProvenLink, provenLinkState, recordAssignedLink, recordProvenLink, resetProvenLinks, transcriptBeganAfter } from "./provenLinks.js";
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
    const t0 = Date.now();
    recordProvenLink("id-a", "conv-1", t0);
    recordProvenLink("id-b", "conv-1", t0);
    recordProvenLink("id-c", "conv-1", t0);
    dropMovedLinks({ "id-a": "conv-2", "id-b": "conv-1" }, t0 + 10_000);
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    dropMovedLinks({ "id-a": "conv-2", "id-b": "conv-1" }, t0 + 5 * 60_000);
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

describe("an entry older than the limit", () => {
  test("is not proof, whether or not the file was written since: the limit is checked on read", () => {
    recordProvenLink("id-a", "conv-1", 1_000);
    expect(provenLinkState("id-a", "conv-1", 1_000 + KEEP_MS)).toBe("proven");
    expect(provenLinkState("id-a", "conv-1", 1_001 + KEEP_MS)).toBe("none");
  });
});

describe("the file is read again when it changed", () => {
  test("on disk, so another writer's entries and removals count at once", () => {
    recordProvenLink("id-a", "conv-1");
    flushProvenLinks();
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    // A different size, since the stamp that tells a changed file is its size and modified time.
    fs.writeFileSync(file(), JSON.stringify({ "id-b": { conversation: "conv-1", at: Date.now() }, "id-c": { conversation: "conv-1", at: Date.now() } }));
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
    expect(provenLinkState("id-b", "conv-1")).toBe("proven");
    fs.writeFileSync(file(), "{ not json");
    expect(provenLinkState("id-b", "conv-1")).toBe("unreadable");
  });

  test("but never while changes are pending, which would lose them", () => {
    recordProvenLink("id-a", "conv-1");
    fs.writeFileSync(file(), JSON.stringify({ "id-b": { conversation: "conv-1", at: Date.now() } }));
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
    flushProvenLinks();
    expect(Object.keys(JSON.parse(fs.readFileSync(file(), "utf-8")))).toEqual(["id-a"]);
  });
});

/** A transcript file whose rows carry these dates (a row is a date, a string for a raw line, or a row object). */
function transcript(name: string, rows: Array<string | number | Record<string, unknown>>, tail = "\n"): string {
  const dir = path.join(isolated.dir, "transcripts");
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  const lines = rows.map((r) => typeof r === "string" ? r : JSON.stringify(typeof r === "number" ? { type: "user", timestamp: new Date(r).toISOString() } : r));
  fs.writeFileSync(target, lines.join("\n") + tail);
  return target;
}

describe("an assigned id is proof only when no transcript of it began before the start", () => {
  const PANE = Date.parse("2026-12-20T10:00:00Z");
  const NOW = Date.parse("2026-12-20T12:00:00Z");
  const after = PANE + 60_000;
  const before = PANE - 100 * 86_400_000;

  test("rows after the pane started: written down", () => {
    expect(transcriptBeganAfter(transcript("new.jsonl", [after, after + 1000]), PANE, "claude", NOW)).toBe(true);
    recordAssignedLink("id-a", "conv-1", transcript("new2.jsonl", [after]), PANE, NOW);
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
  });

  test("an id that was in use before the start (its first rows are older): not written down", () => {
    recordAssignedLink("id-a", "conv-1", transcript("old.jsonl", [before, before + 1000, after]), PANE, NOW);
    expect(provenLinkState("id-a", "conv-1")).toBe("none");
  });

  test("no transcript yet is a fresh start: written down", () => {
    recordAssignedLink("id-a", "conv-1", path.join(isolated.dir, "transcripts", "not-yet.jsonl"), PANE, NOW);
    expect(provenLinkState("id-a", "conv-1")).toBe("proven");
  });

  test("what is unclear is not written down: no place for the file, one that cannot be read, no date, an unknown start", () => {
    recordAssignedLink("id-1", "conv-1", undefined, PANE, NOW);
    recordAssignedLink(undefined, "conv-1", transcript("noid.jsonl", [after]), PANE, NOW);
    recordAssignedLink("id-2", "conv-1", path.join(isolated.dir, "transcripts"), PANE, NOW);
    recordAssignedLink("id-3", "conv-1", transcript("nodate.jsonl", [{ type: "summary" }]), PANE, NOW);
    recordAssignedLink("id-4", "conv-1", transcript("nostart.jsonl", [after]), undefined, NOW);
    recordAssignedLink("id-5", "conv-1", path.join(transcript("plain.jsonl", [after]), "below-a-file.jsonl"), PANE, NOW);
    for (const id of ["id-1", "undefined", "id-2", "id-3", "id-4", "id-5"]) expect(provenLinkState(id, "conv-1"), id).toBe("none");
  });

  test("the header rows a Claude file opens with carry no time, and the transcript still counts (the repo's own fixtures, and made up ones)", () => {
    const fixture = (name: string) => path.join(import.meta.dir, "__fixtures__", "claude-account-copy", name);
    const start = Date.parse("2026-11-30T00:00:00Z");
    const end = Date.parse("2026-12-02T00:00:00Z");
    for (const name of ["original.jsonl", "copy.jsonl"]) {
      expect(transcriptBeganAfter(fixture(name), start, "claude", end), name).toBe(true);
      // The same file for a start after its rows: its dated rows are older.
      expect(transcriptBeganAfter(fixture(name), end, "claude", end + 86_400_000), name).toBe(false);
    }
    const header = [{ type: "session-owner", accountUuid: "a" }, { type: "api-request-route" }, { type: "file-history-snapshot", snapshot: { timestamp: after } }, { type: "last-prompt" }];
    expect(transcriptBeganAfter(transcript("headers.jsonl", [...header, after, after + 1]), PANE, "claude", NOW)).toBe(true);
    // Every header kind a Claude file of the fixtures opens with, one at a time.
    for (const type of ["session-owner", "api-request-route", "atis-latch", "tools-used", "derived-from", "cost-state", "data-flow-incomplete", "data-flow-records", "summary", "ai-title", "custom-title", "mode", "permission-mode", "agent-name"]) {
      expect(transcriptBeganAfter(transcript("h-one.jsonl", [{ type }, after]), PANE, "claude", NOW), type).toBe(true);
    }
    // After the first dated row the agent's own later bookkeeping may carry no time (a real file has them all through), and a row that is no object is still unclear.
    expect(transcriptBeganAfter(transcript("h-later.jsonl", [after, { type: "mode" }, { type: "kind-of-a-later-version" }, after + 1]), PANE, "claude", NOW)).toBe(true);
    for (const odd of ["7", "[]", "null", "\"text\""]) expect(transcriptBeganAfter(transcript("h-odd.jsonl", [after, odd, after + 1]), PANE, "claude", NOW), odd).toBe(false);
  });

  test("a row with no time that could carry work in front of the first dated row is no proof, whatever follows", () => {
    const rows: Array<[string, unknown]> = [
      ["a user message", { type: "user", message: { role: "user", content: "an older session's turn" } }],
      ["an assistant message", { type: "assistant", message: { role: "assistant", content: [] } }],
      ["a tool result", { type: "user", toolUseResult: { stdout: "x" } }],
      ["an attachment", { type: "attachment" }],
      ["a kind nobody knows", { type: "never-seen-before" }],
      ["a row with no kind", { note: "x" }],
      ["a row that is not an object", 7],
      ["a row that is a list", []],
    ];
    const dated = (at: number) => ({ type: "user", timestamp: new Date(at).toISOString() });
    for (const [what, row] of rows) {
      expect(transcriptBeganAfter(transcript("u-first.jsonl", [row as Record<string, unknown>, dated(after), dated(after + 1)]), PANE, "claude", NOW), `${what} first`).toBe(false);
      expect(transcriptBeganAfter(transcript("u-header.jsonl", [{ type: "session-owner" }, row as Record<string, unknown>, dated(after)]), PANE, "claude", NOW), `${what} after a header`).toBe(false);
    }
  });

  test("a Codex rollout whose first rows have no time and only the resumed rows do is no proof", () => {
    const meta = (at: number) => ({ type: "session_meta", timestamp: new Date(at).toISOString(), payload: { id: "x", timestamp: new Date(at).toISOString() } });
    const undated = [{ type: "session_meta", payload: { id: "x" } }, { type: "response_item", payload: { type: "message", role: "user" } }, { type: "turn_context", payload: {} }];
    for (const row of undated) expect(transcriptBeganAfter(transcript("cu.jsonl", [row, meta(after), meta(after + 5)]), PANE, "codex", NOW), row.type).toBe(false);
    // The header rows of a Claude file are not a Codex file's.
    expect(transcriptBeganAfter(transcript("cx.jsonl", [{ type: "session-owner" }, meta(after)]), PANE, "codex", NOW)).toBe(false);
  });

  test("a codex rollout is dated by its session_meta, at the top and in its payload", () => {
    const meta = (top: number, inner: number) => ({ type: "session_meta", timestamp: new Date(top).toISOString(), payload: { id: "x", timestamp: new Date(inner).toISOString() } });
    expect(transcriptBeganAfter(transcript("c1.jsonl", [meta(after, after), after + 5]), PANE, "codex", NOW)).toBe(true);
    expect(transcriptBeganAfter(transcript("c2.jsonl", [meta(after, before), after + 5]), PANE, "codex", NOW)).toBe(false);
  });

  test("a fork or a compaction that copies old rows under a new first row: not proof", () => {
    expect(transcriptBeganAfter(transcript("fork.jsonl", [after, before, before + 1000]), PANE, "claude", NOW)).toBe(false);
  });

  test("what is unclear is not proof", () => {
    const cases: Array<[string, string | undefined, number | undefined]> = [
      ["no file given", undefined, PANE],
      ["a file that is not there", path.join(isolated.dir, "transcripts", "missing.jsonl"), PANE],
      ["no row with a date", transcript("u1.jsonl", [{ type: "summary" }, { type: "last-prompt" }]), PANE],
      ["an empty file", transcript("u2.jsonl", []), PANE],
      ["a row that does not parse, between rows", transcript("u3.jsonl", [after, "{ torn", after + 1]), PANE],
      ["a date that does not parse", transcript("u4.jsonl", [{ type: "user", timestamp: "yesterday" }]), PANE],
      ["a date that is not a string", transcript("u5.jsonl", [{ type: "user", timestamp: after }]), PANE],
      ["a date ahead of this machine's clock (it moved)", transcript("u6.jsonl", [NOW + 3_600_000]), PANE],
      ["an unknown start", transcript("u7.jsonl", [after]), undefined],
      ["a start of zero", transcript("u8.jsonl", [after]), 0],
      ["a start that is not a number", transcript("u9.jsonl", [after]), Number.NaN],
    ];
    for (const [what, file, started] of cases) expect(transcriptBeganAfter(file, started, "claude", NOW), what).toBe(false);
  });

  test("the row being written (no newline yet) is not read, and the start is taken after the command is typed, so 30 seconds before it still counts", () => {
    expect(transcriptBeganAfter(transcript("w1.jsonl", [after, "{ \"timestamp\": \"2026-01-01"], ""), PANE, "claude", NOW)).toBe(true);
    expect(transcriptBeganAfter(transcript("w2.jsonl", [PANE - 30_000]), PANE, "claude", NOW)).toBe(true);
    expect(transcriptBeganAfter(transcript("w3.jsonl", [PANE - 30_001]), PANE, "claude", NOW)).toBe(false);
  });

  test("an old row anywhere in the head that is read says no, however many rows come first", () => {
    const filler = { type: "assistant", timestamp: new Date(after).toISOString(), text: "x".repeat(1000) };
    const head = Array.from({ length: 100 }, () => filler);
    expect(transcriptBeganAfter(transcript("big.jsonl", [after, ...head, before]), PANE, "claude", NOW)).toBe(false);
    expect(transcriptBeganAfter(transcript("big2.jsonl", [after, ...head, after + 1]), PANE, "claude", NOW)).toBe(true);
  });
});
