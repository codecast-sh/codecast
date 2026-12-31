import { describe, expect, test } from "bun:test";

// Colors are on whenever stdout is a TTY, which differs between a local run and
// CI, so assert on the text with escapes stripped.
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

import { formatReadResult } from "./formatRead";

// A StructuredOutput call's input IS the agent's deliverable, and a non-full
// read collapses it to one summary line — which readers have mistaken for an
// empty result. The collapsed line must carry the exact --full command; the
// full view must not (it already shows everything).
describe("formatReadResult surfaces collapsed StructuredOutput payloads", () => {
  const readResult = {
    conversation: {
      id: "jx7abcd1234",
      title: "Workflow run",
      project_path: "/Users/x/code/proj",
      message_count: 3,
      updated_at: new Date().toISOString(),
    },
    messages: [
      {
        line: 2,
        role: "assistant",
        content: "",
        timestamp: new Date().toISOString(),
        tool_calls: [
          { name: "StructuredOutput", input: JSON.stringify({ findings: [{ a: 1 }] }) },
        ],
      },
    ],
  };

  test("the collapsed view points at the --full command", () => {
    const out = strip(formatReadResult(readResult));
    expect(out).toContain("StructuredOutput findings[1]");
    expect(out).toContain("full payload: cast read jx7abcd 2 --full");
  });

  test("the full view prints the payload and no hint", () => {
    const out = strip(formatReadResult(readResult, { full: true }));
    expect(out).toContain('"findings"');
    expect(out).not.toContain("full payload:");
  });

  test("ordinary tool calls get no hint", () => {
    const out = strip(formatReadResult({
      ...readResult,
      messages: [{
        line: 2,
        role: "assistant",
        content: "",
        timestamp: new Date().toISOString(),
        tool_calls: [{ name: "Bash", input: JSON.stringify({ command: "ls" }) }],
      }],
    }));
    expect(out).not.toContain("--full");
  });
});

describe("cast read --ask output", () => {
  test("cited lines collapse to the ranges cast read takes", async () => {
    const { lineRanges } = await import("./formatRead");
    expect(lineRanges([9, 3, 4, 5, 5, 12])).toEqual(["3:5", "9", "12"]);
    expect(lineRanges([])).toEqual([]);
  });

  test("the answer leads, then the read commands, then the cost line", async () => {
    const { formatAskResult } = await import("./formatRead");
    const out = strip(formatAskResult({
      conversation: { id: "x", short_id: "jx77tbn", title: "Study", lines: 118 },
      question: "is idea 4 a gap?",
      answer: "Mostly not: collab_grants covers it (msg 493).",
      cited_lines: [493, 494],
      scanned_lines: 118,
      scan_complete: true,
      shown_lines: 118,
      matched_lines: 20,
      model: "claude-haiku-4-5-20251001",
      usage: { input_tokens: 23_456, output_tokens: 312, cost_usd: 0.025 },
      took_ms: 8400,
    }));
    const lines = out.split("\n");
    expect(lines[3]).toBe("Mostly not: collab_grants covers it (msg 493).");
    expect(out).toContain("read: cast read jx77tbn 493:494");
    expect(out).toContain("claude-haiku-4-5 · read 118 lines, 20 matched, showed 118 · 23.5k in / 312 out, $0.025 · 8.4s");
  });

  test("an incomplete read says which stretch it skipped, and tail citations read back from the end", async () => {
    const { formatAskResult } = await import("./formatRead");
    const out = strip(formatAskResult({
      conversation: { id: "x", short_id: "jx7csbd", title: "Whale", lines: 3000 },
      question: "where did it end up?",
      answer: "Reverted at the end (msg -4), after msg 12 first added it.",
      cited_lines: [12, -4, -40],
      scanned_lines: 3000,
      scan_complete: false,
      unread: { after: 1500, before: -1500 },
      shown_lines: 400,
      matched_lines: 30,
      model: "claude-haiku-4-5-20251001",
      usage: { input_tokens: 50_000, output_tokens: 300, cost_usd: 0.05 },
      took_ms: 90_000,
    }));
    expect(out).toContain("3000+ lines");
    expect(out).toContain("read: cast read jx7csbd -40  cast read jx7csbd -4  cast read jx7csbd 12");
    expect(out).toContain("read 3000 lines (too long to read whole: msg 1500 to -1500 not read)");
  });

  test("a tail citation older than a read from the end reaches opens by its message", async () => {
    const { formatAskResult } = await import("./formatRead");
    const out = strip(formatAskResult({
      conversation: { id: "x", short_id: "jx7b8x6", title: "Infra", lines: 18894 },
      question: "what did patch 41 fix?",
      answer: "Prechecks (msg -512), shipped at msg -187.",
      cited_lines: [-512, -187],
      citations: [{ line: -512, message_id: "k17efjbg" }, { line: -187, message_id: "k176f5sr" }],
      scanned_lines: 18894,
      scan_complete: false,
      unread: { after: 7408, before: -11486 },
      shown_lines: 320,
      matched_lines: 900,
      model: "claude-haiku-5-5",
      usage: { input_tokens: 79_500, output_tokens: 1400, cost_usd: 0.009 },
      took_ms: 15_800,
    }));
    expect(out).toContain("read: cast read jx7b8x6#msg-k17efjbg -c 0  cast read jx7b8x6 -187");
    expect(out).not.toContain("cast read jx7b8x6 -512");
  });

  test("a shared short id says which session answered and cites lines by the prefix that reads it", async () => {
    const { formatAskResult } = await import("./formatRead");
    const out = strip(formatAskResult({
      conversation: {
        id: "jx7998sqaaaa",
        short_id: "jx7998s",
        title: "India market simulation",
        lines: 66,
        same_short_id: [{ id: "jx7998seaaaa", title: "Prompt backlog consolidation", updated_at: "2026-12-13T01:34:00Z" }],
      },
      question: "how should feedback flow?",
      answer: "The excerpts do not answer this (msg 1).",
      cited_lines: [1],
      scanned_lines: 66,
      scan_complete: true,
      shown_lines: 66,
      matched_lines: 30,
      model: "claude-haiku-5-5",
      usage: { input_tokens: 12_600, output_tokens: 360, cost_usd: 0.001 },
      took_ms: 3100,
    }));
    expect(out).toContain("! 2 sessions share the short id jx7998s. This is jx7998sq; to read the other:");
    expect(out).toContain("cast read jx7998se   Prompt backlog consolidation");
    expect(out).toContain("read: cast read jx7998sq 1");
    expect(out).not.toContain("cast read jx7998s 1");
  });
});

describe("formatReadResult names what any client's tool did", () => {
  test("a Codex command row (the cloud agents' mirrors) shows its command", () => {
    const out = strip(formatReadResult({
      conversation: { id: "jx78hw6aaaa", title: "t" },
      messages: [{ line: 1, role: "assistant", content: "", tool_calls: [{ name: "commandExecution", input: JSON.stringify({ command: "cat README", cwd: "/workspace" }) }] }],
    } as any));
    expect(out).toContain("commandExecution cat README");
  });

  test("a linked message past line 999 keeps every digit of its number", () => {
    const out = strip(formatReadResult({
      conversation: { id: "jx7b8x6aaaa", title: "t" },
      messages: [{ line: 23416, role: "assistant", content: "hi" }, { line: 12, role: "user", content: "yo" }],
    } as any, { targetLine: 23416 }));
    expect(out).toContain("►23416: ");
    expect(out).toContain("  12: ");
  });
});

// An agent's shell tool keeps only a 2KB preview of output past ~30K
// characters, and a session read past that left the agent paging a saved file
// with sed. A page fits the budget and names the range that continues it, and
// turns that hold only tool results stop printing as bare headers.
describe("formatReadResult fits a page an agent can read whole", () => {
  const conversation = { id: "jx7abcd1234", title: "Long", project_path: "/p", message_count: 40, updated_at: new Date().toISOString() };
  const at = new Date().toISOString();
  const said = (line: number, text: string) => ({ line, role: "assistant", content: text, timestamp: at });
  const resultOnly = (line: number) => ({ line, role: "user", content: "", timestamp: at, tool_results: [{ content: "ok" }] });

  test("codecast's own continue is told apart from one somebody wrote", () => {
    const line = (n: number, over = {}) => ({ line: n, role: "user", content: "continue", timestamp: at, ...over });
    const out = strip(formatReadResult({ conversation, messages: [line(1, { codecast_resume: true }), line(2)] }));
    expect(out.match(/codecast's own continue to a stopped session/g)).toHaveLength(1);
    expect(out).toMatch(/1: \S+ \(codecast's own continue/);
  });

  test("a turn holding only tool results prints nothing unless --full", () => {
    const result = { conversation, messages: [said(1, "hello"), resultOnly(2)] };
    expect(strip(formatReadResult(result))).not.toContain("2: [user]");
    expect(strip(formatReadResult(result, { full: true }))).toContain("<TOOL_RESULTS>");
  });

  test("a forward read stops at the budget and names the rest", () => {
    const messages = Array.from({ length: 10 }, (_, i) => said(i + 1, "x".repeat(1000)));
    const out = strip(formatReadResult({ conversation, messages }, { maxChars: 3500 }));
    expect(out).toContain("   3: ");
    expect(out).not.toContain("   4: ");
    expect(out).toContain("continue: cast read jx7abcd 4:10");
  });

  test("a tail read keeps its newest messages", () => {
    const messages = Array.from({ length: 10 }, (_, i) => said(i - 10, "x".repeat(1000)));
    const out = strip(formatReadResult({ conversation, messages }, { maxChars: 3500 }));
    expect(out).toContain("  -1: ");
    expect(out).not.toContain("  -4: ");
    expect(out).toContain("7 older messages cut");
    expect(out).toContain("read further back: cast read jx7abcd -10:-4");
  });

  test("one message larger than the budget is cut, naming the rest", () => {
    const out = strip(formatReadResult({ conversation, messages: [said(1, "y".repeat(5000)), said(2, "z")] }, { maxChars: 100 }));
    expect(out).not.toContain("y".repeat(5000));
    expect(out).toContain("whole: cast read jx7abcd 1 --full --json");
    expect(out).toContain("continue: cast read jx7abcd 2:2");
  });

  // Every block kept and still past the budget used to index past the end
  // (`blocks[kept.length].line` of undefined): -n 4 --full on a worker's report.
  test("a read of one message larger than the budget does not crash", () => {
    const out = strip(formatReadResult({ conversation, messages: [said(-1, "w".repeat(5000))] }, { maxChars: 100 }));
    expect(out).toContain("message -1 is");
    expect(out).toContain("whole: cast read jx7abcd -1 --full --json");
  });

  test("a short read names the total and how to reach the end", () => {
    const messages = Array.from({ length: 20 }, (_, i) => said(i + 1, "hi"));
    const out = strip(formatReadResult({ conversation: { ...conversation, message_count: 108 }, messages }));
    expect(out).toContain("lines 1-20 of 108; next: cast read jx7abcd 21:40; latest: cast read jx7abcd -n 10");
  });

  test("a tail read on a long session names the earlier range, and says the total is a guess", () => {
    const messages = Array.from({ length: 5 }, (_, i) => said(i - 5, "hi"));
    const out = strip(formatReadResult({ conversation: { ...conversation, message_count: 9000, message_count_exact: false }, messages }));
    expect(out).toContain("the last 5 of about 9000 lines, counted back from the end; earlier: cast read jx7abcd -10:-6");
  });

  test("a tail read that stepped over a trailing compaction says where it is", () => {
    const out = strip(formatReadResult({ conversation: { ...conversation, message_count: 179 }, messages: [said(175, "a"), said(176, "SHIP")], skipped_compaction: 3 }));
    expect(out).toContain("lines 175-176 of 179; then a compaction: cast read jx7abcd 177:179; earlier: cast read jx7abcd 155:174");
    const back = strip(formatReadResult({ conversation: { ...conversation, message_count: 9000, message_count_exact: false }, messages: [said(-4, "SHIP")], skipped_compaction: 3 }));
    expect(back).toContain("line -4 of about 9000; then a compaction: cast read jx7abcd -3:");
  });

  test("a grep read counts its matches and pages on from the last one", () => {
    const out = strip(formatReadResult({ conversation, messages: [said(4, "retry cap"), said(31, "retry cap")], grep: { matches: 2, searched: 900, more: true } }, { grep: "retry cap" }));
    expect(out).toContain('2+ messages contain "retry cap"; more: cast read jx7abcd 32: --grep "retry cap"');
  });

  test("no budget prints everything", () => {
    const messages = Array.from({ length: 10 }, (_, i) => said(i + 1, "x".repeat(1000)));
    expect(strip(formatReadResult({ conversation, messages }))).toContain("  10: ");
  });
});

import { fitReadPage } from "./formatRead";

describe("fitReadPage around a linked message", () => {
  const block = (line: number, size: number) => ({ line, text: `${line}:` + "x".repeat(size) });

  test("keeps the linked message when long context before it fills the page", () => {
    // Three long turns before line 236 used to fill the page, so the read
    // "around linked message (line 236)" ended at 235 and never showed 236.
    const blocks = [block(233, 9000), block(234, 9000), block(235, 9000), block(236, 500), block(237, 500)];
    const page = fitReadPage(blocks, 24_000, "jx7abcd", 236);
    const text = page.texts.join("");
    expect(text).toContain("236:");
    expect(text).toContain("237:");
    expect(text).toContain("235:");
    expect(text).not.toContain("233:x");
    expect(text).toContain("cast read jx7abcd 233:233");
    expect(page.cut).toBe(true);
  });

  test("a linked message larger than the page takes half of it and keeps the reply", () => {
    // A Line run's re-brief to a station is often over 24K; the station's
    // reaction after it is what a reader following the link came for.
    const page = fitReadPage([block(10, 100), block(11, 30_000), block(12, 100)], 24_000, "jx7abcd", 11);
    const text = page.texts.join("");
    expect(text).toContain("cast read jx7abcd 11 --full --json");
    expect(text).toContain("10:");
    expect(text).toContain("12:");
    expect(text.length).toBeLessThan(24_000);
  });

  test("a page that fits is returned whole", () => {
    const blocks = [block(1, 10), block(2, 10)];
    expect(fitReadPage(blocks, 24_000, "jx7abcd", 2)).toEqual({ texts: blocks.map((b) => b.text), cut: false });
  });
});

import { distinctIdPrefix, readRefFor } from "./formatRead";

// Short ids are the first 7 chars of a conversation id, so two conversations
// can share one. A read that landed on one of them names the others with the
// longer prefix that reaches each, and its own hints use the prefix that
// reaches it, so following a hint never opens the other session.
describe("formatReadResult with a shared short id", () => {
  const base = {
    conversation: {
      id: "jx78gqjjkyk3ejtzcgmrbm810h8hs607",
      title: "Mobile branch review",
      project_path: "/Users/x/code/proj",
      message_count: 8,
      updated_at: new Date().toISOString(),
    },
    messages: [
      { line: 2, role: "assistant", content: "", timestamp: new Date().toISOString(), tool_calls: [{ name: "StructuredOutput", input: JSON.stringify({ findings: [] }) }] },
    ],
  };

  test("distinctIdPrefix stops at the first char no other id shares", () => {
    expect(distinctIdPrefix("jx78gqjjkyk", ["jx78gqj0gey"])).toBe("jx78gqjj");
    expect(distinctIdPrefix("jx78gqjjkyk", [])).toBe("jx78gqj");
    expect(distinctIdPrefix("jx78gqjjkyk", ["jx78gqjjkzz"])).toBe("jx78gqjjky");
    expect(readRefFor({ id: "jx78gqjjkyk" })).toBe("jx78gqj");
  });

  test("no note and plain short-id hints when nothing collides", () => {
    const out = strip(formatReadResult(base));
    expect(out).not.toContain("share the short id");
    expect(out).toContain("cast read jx78gqj 2 --full");
  });

  test("names the other session and uses longer prefixes everywhere", () => {
    const out = strip(formatReadResult({
      ...base,
      conversation: {
        ...base.conversation,
        same_short_id: [{ id: "jx78gqj0geycnazw7w0grcj4bx8hrj99", title: "Test PR 16123 on Mac", updated_at: new Date().toISOString() }],
      },
    }));
    expect(out).toContain("2 sessions share the short id jx78gqj. This is jx78gqjj");
    expect(out).toContain("cast read jx78gqj0   Test PR 16123 on Mac");
    expect(out).toContain("cast read jx78gqjj 2 --full");
    expect(out).toContain("   jx78gqjj | ");
  });

  test("a read by the longer prefix lists no others and still prints that prefix", () => {
    const out = strip(formatReadResult({ ...base, conversation: { ...base.conversation, short_id: "jx78gqjj" } }));
    expect(out).not.toContain("share the short id");
    expect(out).toContain("   jx78gqjj | ");
    expect(out).toContain("cast read jx78gqjj 2 --full");
  });
});
