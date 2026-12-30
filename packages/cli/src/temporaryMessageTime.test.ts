import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "./proc.js";
import { CLAUDE_PARSED_TYPES, TAIL_BYTES, endsAtMessage, lastWorkTime, type TranscriptKind } from "./temporaryMessageTime.js";

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-message-time-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

// Row shapes come from parser.ts: Claude `user`/`human`/`assistant`/`system`/`attachment` (queued_command)/`queue-operation`, and Codex `response_item`
// and an `event_msg` whose `task_complete` carries an error. The file's modified time is always later than every row, as after an exit write.
const T0 = Date.parse("2026-12-21T10:00:00.000Z");
const MTIME = T0 + 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
const lines = (...rows: unknown[]) => rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";
let n = 0;
let file: string;
beforeEach(() => { file = path.join(scratch, `f${n++}.jsonl`); });
const write = (text: string) => fs.writeFileSync(file, text);
const claude = (text: string) => { write(text); return lastWorkTime(file, "claude", MTIME); };
const codex = (text: string) => { write(text); return lastWorkTime(file, "codex", MTIME); };

describe("Claude: every row type but the ones known to hold no work counts as a message", () => {
  const MSG = T0 + 60_000;
  const first = { type: "user", timestamp: iso(T0), message: { role: "user", content: "hi" } };
  for (const [name, row] of [
    ["user", { type: "user", timestamp: iso(MSG), message: { content: "x" } }],
    ["human", { type: "human", timestamp: iso(MSG), message: { content: "x" } }],
    ["assistant", { type: "assistant", timestamp: iso(MSG), message: { content: [] } }],
    ["system", { type: "system", subtype: "informational", content: "x", timestamp: iso(MSG) }],
    ["a queued prompt (attachment, queued_command)", { type: "attachment", attachment: { type: "queued_command", prompt: "next" }, timestamp: iso(MSG) }],
    ["any other attachment", { type: "attachment", attachment: { type: "hook_success" }, timestamp: iso(MSG) }],
    ["queue-operation", { type: "queue-operation", operation: "enqueue", content: "next", timestamp: iso(MSG) }],
    ["a type nobody has seen", { type: "brand-new-row", timestamp: iso(MSG) }],
    ["a row with no type at all", { timestamp: iso(MSG) }],
  ] as const) {
    test(`${name}: its time is the newest, not the file's modified time`, () => {
      expect(claude(lines(first, row, { type: "last-prompt", leafUuid: "x" }))).toBe(MSG);
    });
  }

  test("the rows Claude writes on exit are not messages: the file's last work is the last real message", () => {
    const exit = [
      { type: "last-prompt", leafUuid: "x", sessionId: "s", timestamp: iso(MSG + 5000) },
      { type: "cost-state", timestamp: iso(MSG + 5000) },
      { type: "summary", summary: "greeting", leafUuid: "x" },
      { type: "file-history-snapshot", messageId: "m", snapshot: { timestamp: iso(MSG + 5000) } },
      { type: "ai-title", aiTitle: "t" },
      { type: "custom-title", customTitle: "t" },
    ];
    expect(claude(lines({ ...first, timestamp: iso(MSG) }, ...exit))).toBe(MSG);
  });

  test("a file with nothing but rows that hold no work has no message time: its modified time stands", () => {
    expect(claude(lines({ type: "last-prompt", leafUuid: "x" }, { type: "summary", summary: "s" }))).toBe(MTIME);
  });
});

describe("Claude: an undated row of a type the parser reads as no message is not work of unknown time", () => {
  const MSG = T0 + 60_000;
  const first = { type: "user", timestamp: iso(MSG), message: { role: "user", content: "hi" } };

  for (const name of ["original", "copy"]) {
    test(`the real fixture ${name}.jsonl: its last message decides, not the file's modified time`, () => {
      const real = path.join(import.meta.dir, "__fixtures__", "claude-account-copy", `${name}.jsonl`);
      expect(lastWorkTime(real, "claude", Date.parse("2027-01-01T00:00:00.000Z"))).toBe(Date.parse("2026-12-01T07:00:07.000Z"));
    });
  }

  test("undated bookkeeping rows after the last message (session-owner, tools-used, mode, agent-name) do not bring the modified time in", () => {
    const rows = ["session-owner", "tools-used", "mode", "agent-name", "api-request-route", "derived-from", "atis-latch", "data-flow-records", "data-flow-incomplete"].map((type) => ({ type, value: "x" }));
    expect(claude(lines(first, ...rows))).toBe(MSG);
  });

  test("an unknown type WITH a valid timestamp still counts by its time", () => {
    expect(claude(lines(first, { type: "brand-new-row", timestamp: iso(MSG + 90_000) }))).toBe(MSG + 90_000);
  });

  for (const [name, row] of [
    ["an undated user row", { type: "user", message: { content: "x" } }],
    ["an undated human row", { type: "human", message: { content: "x" } }],
    ["an undated assistant row", { type: "assistant", message: { content: [] } }],
    ["an undated system row", { type: "system", subtype: "informational", content: "x" }],
    ["an undated attachment row", { type: "attachment", attachment: { type: "queued_command", prompt: "x" } }],
    ["an undated queue-operation row", { type: "queue-operation", operation: "enqueue", content: "x" }],
    ["an unknown type with a timestamp that is not a date", { type: "tools-used", timestamp: "not a date" }],
    ["an unknown type with a null timestamp", { type: "tools-used", timestamp: null }],
    ["an unknown type with a numeric timestamp", { type: "tools-used", timestamp: 12 }],
    ["a row with no string type", { type: 7, value: "x" }],
    ["a row with no type", { value: "x" }],
  ] as const) {
    test(`${name} still brings the file's modified time in`, () => {
      expect(claude(lines(first, row))).toBe(MTIME);
    });
  }

  test("a row that does not parse still brings the modified time in", () => {
    expect(claude(lines(first, "{\"type\":\"tools-used\",\"va"))).toBe(MTIME);
  });

  test("the list of types the parser reads is the parser's own: a type it learns later is not skipped here", () => {
    const source = fs.readFileSync(path.join(import.meta.dir, "parser.ts"), "utf8");
    const from = source.indexOf("export function extractMessages");
    const body = source.slice(from, source.indexOf("\nexport function", from + 10));
    const read = new Set([...body.matchAll(/(?:entry\.type|normalizedType)\s*[!=]==\s*"([^"]+)"/g)].map((m) => m[1]));
    expect([...read].sort()).toEqual([...CLAUDE_PARSED_TYPES].sort());
  });
});

describe("Codex: a response item counts, and so does anything not known to hold no work", () => {
  const MSG = T0 + 60_000;
  const first = { timestamp: iso(T0), type: "response_item", payload: { type: "message", role: "user", content: [] } };
  for (const [name, row] of [
    ["a message", { timestamp: iso(MSG), type: "response_item", payload: { type: "message", role: "assistant", content: [] } }],
    ["a function call", { timestamp: iso(MSG), type: "response_item", payload: { type: "function_call", name: "x", arguments: "{}" } }],
    ["a reasoning item", { timestamp: iso(MSG), type: "response_item", payload: { type: "reasoning", summary: [] } }],
    ["a failed task_complete", { timestamp: iso(MSG), type: "event_msg", payload: { type: "task_complete", error: { message: "boom" } } }],
    ["an event nobody has seen", { timestamp: iso(MSG), type: "event_msg", payload: { type: "brand_new_event" } }],
    ["an event with no payload", { timestamp: iso(MSG), type: "event_msg" }],
    ["a row type nobody has seen", { timestamp: iso(MSG), type: "compacted", payload: {} }],
  ] as const) {
    test(`${name}: its time is the newest`, () => {
      expect(codex(lines(first, row, { timestamp: iso(MSG + 9000), type: "event_msg", payload: { type: "token_count" } }))).toBe(MSG);
    });
  }

  test("the rows Codex writes after its last item are not messages", () => {
    expect(codex(lines(
      { ...first, timestamp: iso(MSG) },
      { timestamp: iso(MSG + 5000), type: "event_msg", payload: { type: "token_count", info: null } },
      { timestamp: iso(MSG + 6000), type: "event_msg", payload: { type: "task_started" } },
      { timestamp: iso(MSG + 7000), type: "event_msg", payload: { type: "task_complete", error: null } },
      { timestamp: iso(MSG + 8000), type: "turn_context", payload: { model: "m" } },
      { timestamp: iso(MSG + 9000), type: "session_meta", payload: { id: "x" } },
    ))).toBe(MSG);
  });
});

describe("a row that cannot be read or dated makes the file's modified time count too", () => {
  const OLD = T0 + 60_000;
  const old = { type: "user", timestamp: iso(OLD), message: { content: "x" } };

  test("a half-written last row, with or without its newline", () => {
    expect(claude(lines(old) + '{"type":"assistant","timestamp":"2026-12-21T10')).toBe(MTIME);
    expect(claude(lines(old, '{"type":"assistant","timestam'))).toBe(MTIME);
  });

  test("a row in the middle that does not parse, and a row that is not an object", () => {
    expect(claude(lines(old, "{ not json", old))).toBe(MTIME);
    expect(claude(lines(old, "[1,2]", old))).toBe(MTIME);
    expect(claude(lines(old, "null", old))).toBe(MTIME);
  });

  test("a counted row with no timestamp, a timestamp that is no date, or one that is not text", () => {
    expect(claude(lines(old, { type: "user", message: {} }))).toBe(MTIME);
    expect(claude(lines(old, { type: "assistant", timestamp: "yesterday-ish" }))).toBe(MTIME);
    expect(claude(lines(old, { type: "assistant", timestamp: 12345 }))).toBe(MTIME);
    expect(codex(lines({ timestamp: iso(OLD), type: "response_item", payload: {} }, { type: "response_item", payload: {} }))).toBe(MTIME);
  });

  test("an unreadable row older than the newest message never lowers it below the newest", () => {
    expect(lastWorkTime((write(lines(old, "{ not json")), file), "claude", OLD - 1000)).toBe(OLD);
  });

  test("blank lines are nothing", () => {
    expect(claude(`\n${lines(old)}\n\n`)).toBe(OLD);
  });

  test("a file that cannot be opened is judged by its modified time", () => {
    expect(lastWorkTime(path.join(scratch, "missing.jsonl"), "claude", MTIME)).toBe(MTIME);
    fs.mkdirSync(file);
    expect(lastWorkTime(file, "codex", MTIME)).toBe(MTIME);
  });

  test("a named pipe does not hang the read, and a folder is judged by its time", () => {
    execFileSync("mkfifo", [file]);
    expect(lastWorkTime(file, "claude", MTIME)).toBe(MTIME);
  });

  test("a symlink is not followed", () => {
    const target = path.join(scratch, "target.jsonl");
    fs.writeFileSync(target, lines({ type: "user", timestamp: iso(T0 + 1), message: {} }));
    fs.symlinkSync(target, file);
    expect(lastWorkTime(file, "claude", MTIME)).toBe(MTIME);
  });
});

describe("only the end of a long file is read", () => {
  const OLD = T0 + 60_000;
  const old = { type: "user", timestamp: iso(OLD), message: { content: "x".repeat(500) } };
  const oldRow = JSON.stringify(old) + "\n";
  const filler = (bytes: number) => oldRow.repeat(Math.ceil(bytes / oldRow.length));

  test("a row that cannot be parsed outside the window is not looked at", () => {
    // 100 bytes of garbage in the head, more than TAIL_BYTES of old messages after it.
    const text = "{ garbage in the head }\n" + filler(TAIL_BYTES + 10_000);
    expect(Buffer.byteLength(text)).toBeGreaterThan(TAIL_BYTES + 10_000);
    expect(claude(text)).toBe(OLD);
  });

  test("the same garbage inside the window counts", () => {
    expect(claude(filler(TAIL_BYTES - 10_000) + "{ garbage in the window }\n" + filler(5000))).toBe(MTIME);
  });

  test("a row the window cuts in two is skipped, not read as garbage", () => {
    const cut = JSON.stringify({ type: "user", timestamp: iso(OLD + 1000), message: { content: "y".repeat(3000) } }) + "\n";
    const tail = filler(TAIL_BYTES - 1500);
    const text = filler(20_000) + cut + tail;
    const start = Buffer.byteLength(text) - TAIL_BYTES;
    // The window starts inside `cut`, 1500 bytes or so before its end.
    expect(start).toBeGreaterThan(Buffer.byteLength(filler(20_000)));
    expect(start).toBeLessThan(Buffer.byteLength(filler(20_000) + cut) - 1);
    expect(claude(text)).toBe(OLD);
  });

  test("a window that starts exactly on a row's first byte reads that row", () => {
    // The window opens on the only late message. The row before it is garbage, ending in the newline just before the window.
    const lateAt = OLD + 999_999;
    const lateWith = (pad: number) => JSON.stringify({ type: "assistant", timestamp: iso(lateAt), message: { content: "p".repeat(pad) } }) + "\n";
    const copies = Math.floor((TAIL_BYTES - lateWith(0).length) / oldRow.length);
    const late = lateWith(TAIL_BYTES - copies * oldRow.length - lateWith(0).length);
    const tail = late + oldRow.repeat(copies);
    expect(Buffer.byteLength(tail)).toBe(TAIL_BYTES);
    expect(claude("{ garbage head }\n" + tail)).toBe(lateAt);
  });

  test("a window that starts a few bytes before the end of a row skips that row's rest, and its message with it", () => {
    const lateAt = OLD + 999_999;
    const late = JSON.stringify({ type: "assistant", timestamp: iso(lateAt), message: { content: "p".repeat(2000) } }) + "\n";
    const rowWith = (pad: number) => JSON.stringify({ type: "user", timestamp: iso(OLD), message: { content: "x".repeat(pad) } }) + "\n";
    const want = TAIL_BYTES - 5; // the window opens 5 bytes before the first row after `late`
    const copies = Math.floor((want - rowWith(0).length) / oldRow.length);
    const tail = rowWith(want - copies * oldRow.length - rowWith(0).length) + oldRow.repeat(copies);
    expect(Buffer.byteLength(tail)).toBe(want);
    // The row `late` is cut by the window, so its message is not read: the old messages after it decide.
    expect(claude("{ garbage head }\n" + late + tail)).toBe(OLD);
  });

  test("a small file is read from its first byte: its first row is never skipped", () => {
    expect(claude(lines({ type: "assistant", timestamp: iso(OLD + 7000), message: {} }, { type: "last-prompt" }))).toBe(OLD + 7000);
  });
});

const kinds: TranscriptKind[] = ["claude", "codex"];
test("both kinds are covered", () => expect(kinds).toEqual(["claude", "codex"]));

describe("whether the transcript ends at the message the server held last", () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 7, 0, n)).toISOString();
  const text = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const ends = (kind: TranscriptKind, body: string, uuid = "held") => { write(body); return endsAtMessage(file, kind, uuid); };
  const first = { type: "user", uuid: "first", timestamp: at(1), message: { role: "user", content: "hi" } };
  const held = { type: "assistant", uuid: "held", timestamp: at(2), message: { role: "assistant", content: "hello" } };

  test("Claude: alone, and with the rows it writes at the end of a turn and on exit", () => {
    expect(ends("claude", text(first, held))).toBe(true);
    expect(ends("claude", text(first, held, { type: "system", subtype: "turn_duration", uuid: "t", timestamp: at(3) }, { type: "queue-operation", operation: "dequeue", timestamp: at(3) },
      { type: "attachment", uuid: "a", timestamp: at(3), attachment: { type: "hook_success" } }, { type: "last-prompt", timestamp: at(4) }, { type: "session-owner" }))).toBe(true);
  });

  test("Claude: anything after it that a person or the agent wrote, or that cannot be told, says no", () => {
    const after: [string, string][] = [
      ["a user message in the same second", text({ ...first, uuid: "x", timestamp: at(2) })],
      ["a tool result", text({ type: "user", uuid: "x", timestamp: at(3), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } })],
      ["a queued prompt that was delivered", text({ type: "attachment", uuid: "x", timestamp: at(3), attachment: { type: "queued_command", prompt: "next" } })],
      ["a queued prompt that was not", text({ type: "queue-operation", operation: "enqueue", timestamp: at(3), content: "next" })],
      ["a dated row of an unknown type", text({ type: "brand-new-row", timestamp: at(3) })],
      ["a half-written row", '{"type":"user","uu'],
    ];
    for (const [name, rows] of after) expect(ends("claude", text(first, held) + rows), name).toBe(false);
  });

  test("Claude: a prompt queued before it and never delivered says no, wherever it stands in the file", () => {
    const enqueue = (content: unknown, n = 1) => ({ type: "queue-operation", operation: "enqueue", timestamp: at(n), content });
    const dequeue = { type: "queue-operation", operation: "dequeue", timestamp: at(1) };
    const said = (content: string, uuid = "q") => ({ type: "user", uuid, timestamp: at(1), message: { role: "user", content } });
    const attached = (prompt: string) => ({ type: "attachment", uuid: "q", timestamp: at(1), attachment: { type: "queued_command", prompt } });
    const cases: [string, unknown[], boolean][] = [
      ["queued while the reply was written", [first, enqueue("next"), held], false],
      ["taken out of the queue, and delivered nowhere", [first, enqueue("next"), { ...enqueue("next"), operation: "remove" }, held], false],
      ["dequeued, and delivered nowhere", [first, enqueue("next"), dequeue, held], false],
      ["delivered as a turn of its own", [first, enqueue("next"), dequeue, said("next"), held], true],
      ["delivered in the middle of a turn", [first, enqueue("next"), { ...enqueue("next"), operation: "remove" }, attached("next"), held], true],
      ["the same words queued twice and delivered once", [first, enqueue("next"), enqueue("next"), said("next"), held], false],
      ["the same words said before it was queued", [first, said("next"), enqueue("next"), held], false],
      ["other words that hold it", [first, enqueue("next"), said("next, please"), held], false],
      ["delivered in a row the server is never sent", [first, enqueue("next"), { ...said("next"), isMeta: true }, held], false],
      ["words that cannot be read", [first, enqueue([{ type: "text", text: "next" }]), held], false],
    ];
    for (const [name, rows, whole] of cases) expect(ends("claude", text(...rows)), name).toBe(whole);
    // Behind the tail that is read for the rest: the padding is a reply longer than that window.
    const long = { ...held, uuid: "long", timestamp: at(1), message: { role: "assistant", content: "x".repeat(TAIL_BYTES + 1000) } };
    expect(ends("claude", text(first, enqueue("next"), long, held))).toBe(false);
    expect(ends("claude", text(first, enqueue("next"), said("next"), long, held))).toBe(true);
    expect(ends("claude", text(first, long, held))).toBe(true);
    // A torn row that names the queue: what it queued is not known.
    expect(ends("claude", text(first) + '{"type":"queue-operation","operation":"enq\n' + text(long, held))).toBe(false);
  });

  test("Claude: a transcript without the message says no, and so does a file that is not there", () => {
    expect(ends("claude", text(first))).toBe(false);
    expect(ends("claude", "{}\n")).toBe(false);
    expect(endsAtMessage(path.join(scratch, "missing.jsonl"), "claude", "held")).toBe(false);
  });

  test("Codex: the last item with its bookkeeping, and not with an item or an unknown row after it", () => {
    const item = (id: string, n: number) => ({ type: "response_item", timestamp: at(n), payload: { type: "message", id, role: "assistant", content: [{ type: "output_text", text: "hello" }] } });
    const tokens = { type: "event_msg", timestamp: at(9), payload: { type: "token_count" } };
    const uuid = "codex-message-held";
    expect(ends("codex", text(item("first", 1), item("held", 2), tokens), uuid)).toBe(true);
    expect(ends("codex", text(item("held", 2), item("later", 2), tokens), uuid)).toBe(false);
    expect(ends("codex", text(item("held", 2), { type: "compacted", timestamp: at(3), payload: {} }), uuid)).toBe(false);
    expect(ends("codex", text(item("first", 1)), uuid)).toBe(false);
  });
});
