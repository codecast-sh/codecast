import { describe, expect, test } from "bun:test";
import { formatMonitor } from "./formatter";

// The `cast sessions` SNAPSHOT renderer. The watch stream already handled kills
// correctly (a killed row emits `gone`, not a transition), but the snapshot did
// not: classifyWorkState collapses a retired row to "idle" — kill outranks every
// other signal — so a killed session printed as an ordinary idle one, with its
// tmux and process possibly still alive. These pin the killed marker's rendering.

// Colors are on whenever stdout is a TTY, which differs between a local run and
// CI, so assert on the text with escapes stripped.
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function session(overrides: Record<string, any> = {}) {
  return {
    id: "conversations_abc123",
    session_id: "sess-1",
    title: "Ship the thing",
    project_path: "/Users/x/code/proj",
    updated_at: new Date().toISOString(),
    message_count: 12,
    agent_type: "claude",
    work_state: "idle",
    is_pinned: false,
    is_live: false,
    awaiting_input: false,
    idle_summary: null,
    last_user_message: null,
    active_plan: null,
    active_task: null,
    ...overrides,
  };
}

function result(sessions: any[], counts: Record<string, number> = {}) {
  return {
    sessions,
    counts: {
      working: 0, needs_input: 0, idle: sessions.length, pinned: 0, live: 0,
      total: sessions.length, ...counts,
    } as any,
    scope: "you",
  };
}

// The liveness glyph is a three-way verdict, not a boolean. A row whose last
// word from its device was "I am working", with no heartbeat behind it now, is
// unverifiable: its daemon stopped answering and nobody watched the agent end.
// Printing it as an ordinary settled row is the rounding-down that
// @codecast/shared/contracts liveness.ts exists to stop (ct-49557).
describe("formatMonitor marks unverifiable liveness", () => {
  const badgeLine = (s: Record<string, any>) =>
    strip(formatMonitor(result([session(s)]), { all: true }))
      .split("\n")
      .find((l) => l.includes("Ship the thing")) ?? "";

  test("a live row keeps the filled dot", () => {
    expect(badgeLine({ is_live: true, agent_status: "working" })).toContain("●");
  });

  test("mid-work with no heartbeat prints the dim ?", () => {
    const line = badgeLine({ is_live: false, agent_status: "working" });
    expect(line).toContain("?");
    expect(line).not.toContain("○");
  });

  test("a settled row keeps the hollow ring", () => {
    const line = badgeLine({ is_live: false, agent_status: "idle" });
    expect(line).toContain("○");
    expect(line).not.toContain("?");
  });

  test("a killed row was torn down, not lost — hollow ring, no ?", () => {
    const line = badgeLine({ is_live: false, is_killed: true, agent_status: "working" });
    expect(line).toContain("○");
    expect(line).not.toContain("?");
  });
});

describe("formatMonitor shows a move its machine has not run yet", () => {
  test("queued, then picked up; never as a failure", () => {
    const queuedAt = new Date(Date.now() - 2 * 60_000).toISOString();
    const queued = strip(formatMonitor(result([session({ resume_queued: { machine: "jb-m2-pro", queued_at: queuedAt, picked_up: false } })]), { all: true }));
    expect(queued).toContain("⇢ move to jb-m2-pro queued 2 min ago: it starts there once jb-m2-pro picks it up");
    const starting = strip(formatMonitor(result([session({ resume_queued: { machine: "jb-m2-pro", queued_at: queuedAt, picked_up: true } })]), { all: true }));
    expect(starting).toContain("⇢ jb-m2-pro picked up the move and is starting it");
    expect(strip(formatMonitor(result([session()]), { all: true }))).not.toContain("⇢");
  });
});

describe("formatMonitor renders the killed marker", () => {
  test("a killed row is badged `killed`", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })]), { all: true }));
    expect(out).toContain("killed");
    expect(out).toContain("Ship the thing");
  });

  test("an ordinary idle row is NOT badged killed", () => {
    const out = strip(formatMonitor(result([session()]), { all: true }));
    expect(out).not.toContain("killed");
  });

  // The regression proper: kill collapses work_state to "idle", so the badge is
  // the ONLY thing distinguishing a retired session from a live-but-quiet one.
  // Without the marker these two rows render identically.
  test("killed and ordinary idle rows do not render identically", () => {
    const killedOut = strip(formatMonitor(result([session({ is_killed: true })]), { all: true }));
    const idleOut = strip(formatMonitor(result([session()]), { all: true }));
    expect(killedOut).not.toBe(idleOut);
  });

  // A killed row stays pinned-visible; both tags must show, not one replacing
  // the other — pinned is why it is still listed, killed is what it is.
  test("a killed AND pinned row shows both tags", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true, is_pinned: true })]), { all: true }));
    expect(out).toContain("killed");
    expect(out).toContain("pinned");
  });

  test("the killed tag rides the state badge line, next to the work state", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })]), { all: true }));
    const badgeLine = out.split("\n").find((l) => l.includes("Ship the thing"))!;
    expect(badgeLine).toMatch(/idle\s+killed/);
  });
});

// Where the badge actually shows. A killed row classifies as idle
// (classifyWorkState gives kill precedence), and the DEFAULT view renders only
// NEEDS YOU + WORKING, collapsing idle to a "+ N idle" line — so plain
// `cast sessions` shows no card for a killed session at all, pinned or not.
// That is intended (a killed row IS idle, and idle rows collapse), but the
// feature is narrower than "the snapshot badges killed rows" suggests, so it
// gets pinned here rather than left for the next reader to discover.
describe("formatMonitor default view collapses killed rows", () => {
  test("plain `cast sessions` renders no card for a killed row", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })])));
    expect(out).not.toContain("Ship the thing");
    expect(out).toContain("+ 1 idle");
  });

  // Pinning changes sort order, not grouping — it does not add a group.
  test("pinning a killed row does not surface it in the default view", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true, is_pinned: true })])));
    expect(out).not.toContain("Ship the thing");
    expect(out).not.toContain("killed");
  });

  test("-a reveals the row and its killed badge", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })]), { all: true }));
    expect(out).toContain("Ship the thing");
    expect(out).toContain("killed");
  });

  test("--state idle also reveals it", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })]), { state: "idle" }));
    expect(out).toContain("killed");
  });

  // The summary line is the ONLY killed signal in the default view.
  test("the summary still reports the killed count in the default view", () => {
    const out = strip(formatMonitor(result([session({ is_killed: true })], { killed: 1 })));
    expect(out.split("\n")[1]).toContain("killed 1");
  });
});

// The summary line reported stashed and dismissed as ONE `dismissed` figure,
// which hid how many agents were still running: stashed keeps the agent ALIVE,
// dismissed does not. Killed is a third state again, distinct from both.
describe("formatMonitor reports the three retirement states separately", () => {
  const summaryOf = (counts: Record<string, number>) =>
    strip(formatMonitor(result([], counts))).split("\n")[1];

  test("stashed is reported under its own name, not folded into dismissed", () => {
    const line = summaryOf({ stashed: 4, dismissed: 7 });
    expect(line).toContain("stashed 4");
    expect(line).toContain("dismissed 7");
  });

  test("killed is reported separately from dismissed", () => {
    const line = summaryOf({ dismissed: 7, killed: 1 });
    expect(line).toContain("killed 1");
    expect(line).toContain("dismissed 7");
  });

  test("all three appear together when all three are nonzero", () => {
    const line = summaryOf({ stashed: 4, dismissed: 7, killed: 1 });
    expect(line).toMatch(/stashed 4.*dismissed 7.*killed 1/);
  });

  // Zero-valued states stay off the line — the summary only names what exists.
  test("a state with no rows is omitted", () => {
    const line = summaryOf({ dismissed: 7 });
    expect(line).toContain("dismissed 7");
    expect(line).not.toContain("stashed");
    expect(line).not.toContain("killed");
  });
});

// ── Feed cards: where a session ACTUALLY works ────────────────────────────────
// A card must reveal worktree residence, machine, recent edits, and latest
// activity — the four signals whose absence made agents mis-attribute
// working-tree edits and message the wrong session (jx7fnt5 → jx7b88a).
import { formatFeedResults, worktreeFromPath, feedFilePath } from "./formatter";

function feedConv(overrides: Record<string, any> = {}) {
  return {
    id: "conversations_feed1",
    title: "Budget mandate",
    project_path: "/Users/x/src/app",
    updated_at: new Date().toISOString(),
    message_count: 9000,
    work_state: "working",
    preview: [
      { line: 1, role: "user", content: "the founding goal" },
      { line: 2, role: "assistant", content: "the plan" },
    ],
    ...overrides,
  };
}

describe("formatFeedResults location + activity lines", () => {
  test("renders worktree, machine, edits, and the latest-messages tail", () => {
    const out = strip(
      formatFeedResults({
        conversations: [
          feedConv({
            worktree: "cockpit-bill",
            machine: "mac-studio",
            // Machine shows because this is another person's session; a
            // single-machine feed of your own sessions hides the label.
            user: { name: "sam", email: null },
            recent_files: [
              "/Users/x/src/app/.codecast/worktrees/cockpit-bill/src/budget/types.ts",
              "/Users/x/src/app/src/budget/page.tsx",
            ],
            tail: [
              { line: 8999, role: "user", content: "latest ask" },
              { line: 9000, role: "assistant", content: "latest answer" },
            ],
          }),
        ],
        scope: "global",
      } as any),
    );
    expect(out).toContain("worktree cockpit-bill");
    expect(out).toContain("on mac-studio");
    expect(out).toContain("edits:");
    expect(out).toContain("budget/types.ts");
    expect(out).toContain("the founding goal");
    expect(out).toContain("⋮");
    expect(out).toContain("latest answer");
    expect(out).toContain("8999");
    expect(out).toContain("cast diff");
  });

  test("derives worktree residence from recent edit paths when unregistered", () => {
    const out = strip(
      formatFeedResults({
        conversations: [
          feedConv({
            recent_files: ["/Users/x/src/app/.codecast/worktrees/fix-auth/src/a.ts"],
          }),
        ],
        scope: "global",
      } as any),
    );
    expect(out).toContain("worktree fix-auth");
  });

  test("summary line renders only for non-working sessions", () => {
    const base = { idle_summary: "Repaired 26 searches; watching conversion." };
    const idle = strip(
      formatFeedResults({ conversations: [feedConv({ ...base, work_state: "needs_input" })], scope: "g" } as any),
    );
    const working = strip(
      formatFeedResults({ conversations: [feedConv({ ...base, work_state: "working" })], scope: "g" } as any),
    );
    expect(idle).toContain("summary: Repaired 26 searches");
    expect(working).not.toContain("summary:");
  });

  test("a card with none of the new fields renders exactly as before", () => {
    const out = strip(formatFeedResults({ conversations: [feedConv()], scope: "g" } as any));
    expect(out).toContain("Budget mandate");
    expect(out).toContain("the founding goal");
    expect(out).not.toContain("worktree");
    expect(out).not.toContain("edits:");
  });
});

describe("worktreeFromPath", () => {
  test("extracts the worktree segment", () => {
    expect(worktreeFromPath("/a/.codecast/worktrees/fix-auth/src/x.ts")).toBe("fix-auth");
    expect(worktreeFromPath("/a/src/x.ts")).toBeUndefined();
    expect(worktreeFromPath(undefined)).toBeUndefined();
  });
});

describe("feed machine label discrimination", () => {
  test("hidden when every card is your own on one machine; shown across all once two machines appear", () => {
    const solo = strip(
      formatFeedResults({ conversations: [feedConv({ machine: "mbp" })], scope: "g" } as any),
    );
    expect(solo).not.toContain("on mbp");
    const mixed = strip(
      formatFeedResults({
        conversations: [feedConv({ machine: "mbp" }), feedConv({ machine: "mac-studio" })],
        scope: "g",
      } as any),
    );
    expect(mixed).toContain("on mbp");
    expect(mixed).toContain("on mac-studio");
  });
});

describe("feedFilePath", () => {
  test("relativizes against the project and the worktree copy", () => {
    expect(feedFilePath("/Users/x/src/app/packages/cli/src/a.ts", "/Users/x/src/app")).toBe(
      "packages/cli/src/a.ts",
    );
    expect(
      feedFilePath("/Users/x/src/app/.codecast/worktrees/fix-auth/packages/cli/src/a.ts", "/Users/x/src/app"),
    ).toBe("packages/cli/src/a.ts");
  });

  test("keeps a foreign absolute path visibly absolute", () => {
    expect(feedFilePath("/Users/ec2-user/work/repo/src/a.ts", "/Users/x/src/app")).toContain("/Users/ec2-user");
  });
});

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

// Every surface that lists sessions for an agent shows the same liveness line:
// state badge plus last activity age. Messages sent to sessions quiet past the
// one hour prompt cache rebuild their whole context, and agents could not see
// from search or context results that a session was old, killed, or ended.
import { formatSearchResults, formatContextResults, formatSessionPresence } from "./formatter";

describe("session presence on search, context, and feed", () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

  test("formatSessionPresence shows badge and age, and the age alone without liveness facts", () => {
    expect(strip(formatSessionPresence({ work_state: "working", is_live: true, updated_at: new Date().toISOString() })))
      .toBe("● working | just now");
    expect(strip(formatSessionPresence({ work_state: "idle", is_killed: true, updated_at: hoursAgo(3) })))
      .toBe("○ idle killed | 3 hours ago");
    expect(strip(formatSessionPresence({ updated_at: hoursAgo(3) }))).toBe("3 hours ago");
  });

  test("a completed row reads ended unless it is live again or killed", () => {
    const at = hoursAgo(2);
    expect(strip(formatSessionPresence({ work_state: "done", is_completed: true, updated_at: at }))).toBe("○ done ended | 2 hours ago");
    expect(strip(formatSessionPresence({ work_state: "working", is_live: true, is_completed: true, updated_at: at }))).not.toContain("ended");
    expect(strip(formatSessionPresence({ work_state: "idle", is_killed: true, is_completed: true, updated_at: at }))).not.toContain("ended");
  });

  test("search result meta carries the badge", () => {
    const out = strip(formatSearchResults({
      total_matches: 1,
      conversations: [{
        id: "jx7abcdef", title: "Old auth work", project_path: null, updated_at: hoursAgo(5),
        message_count: 40, work_state: "idle", is_killed: true, matches: [], context: [],
      }],
    }));
    expect(out).toContain("jx7abcd | ○ idle killed | 5 hours ago | 40 msgs");
  });

  test("a hit whose short id is shared prints the prefix that reaches it", () => {
    const out = strip(formatSearchResults({
      total_matches: 1,
      conversations: [{
        id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", project_path: null, updated_at: hoursAgo(1),
        message_count: 40, work_state: "working", matches: [], context: [],
      }],
    }));
    expect(out).toContain("jx74a65t | ");
  });

  test("a partial operator answer says where it stopped", () => {
    const out = strip(formatSearchResults({
      total_matches: 0,
      conversations: [],
      truncated: ["file:src/a.ts read the newest 4000 edits; add before: or after: to reach others"],
    }));
    expect(out).toContain("Partial: file:src/a.ts read the newest 4000 edits");
    expect(out).toContain("No matches found.");
  });

  test("context rows carry the badge in place of a bare date", () => {
    const out = strip(formatContextResults({
      query: "auth",
      sessions: [{ id: "jx7live01", title: "Auth now", project_path: null, updated_at: new Date().toISOString(), message_count: 3, match_type: "text", work_state: "working", is_live: true }],
      related_files: [],
    }));
    expect(out).toContain('[jx7live] ● working | just now - "Auth now"');
  });

  test("the feed card keeps its badge and age", () => {
    const out = strip(formatFeedResults({ conversations: [feedConv({ is_live: true })], scope: "g" } as any));
    expect(out).toContain("● working | just now");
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

// 2487 of 2578 searches were piped through head or grep, and match "lines"
// were the match's rank, which agents passed to `cast read` as positions.
describe("cast search output", () => {
  const result = {
    total_matches: 2,
    conversations: [{
      id: "jx7abcd1234", title: "Retry work", project_path: "/p", updated_at: new Date().toISOString(), message_count: 300,
      matches: [{ line: 1, role: "user", content: "the retry cap", timestamp: "", message_id: "k57msg" }, { line: 2, role: "assistant", content: "kept the retry cap", timestamp: "" }],
      context: [],
    }],
  };

  test("matches print without rank numbers, a message id opens the match in place, and the footer names --grep", async () => {
    const { formatSearchResults } = await import("./formatter");
    const out = strip(formatSearchResults(result as any, { text: "retry cap" }));
    expect(out).not.toMatch(/^\s+1: /m);
    expect(out).toContain("↳ cast read jx7abcd#k57msg -c 3");
    expect(out).toContain('cast read <id> --grep "retry cap"');
  });

  test("-l prints one line per session with its match count", async () => {
    const { formatSearchSessions } = await import("./formatter");
    const out = strip(formatSearchSessions(result as any, { text: "retry cap" })).split("\n");
    expect(out[0]).toMatch(/^jx7abcd  2 matches +Retry work  .*300 msgs/);
    expect(out[1]).toBe('inside one: cast read <id> --grep "retry cap"');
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

// Under the owners model (team feature session_owners) a wait an agent owner
// answers is the agent's: `cast sessions` files it under DORMANT, "with
// @role", while work_state stays the session's own for agents watching it.
describe("formatMonitor files an agent-answered wait under DORMANT", () => {
  test("with_owner moves the row from NEEDS YOU to DORMANT and names the owner; without it the row is NEEDS YOU", () => {
    const waiting = session({ work_state: "needs_input" });
    const withOwner = strip(formatMonitor(result([{ ...waiting, with_owner: "@growth" }], { needs_input: 0, dormant: 1 })));
    expect(withOwner).toContain("DORMANT (1)");
    expect(withOwner).not.toContain("NEEDS YOU");
    expect(withOwner).toContain("with @growth");
    const plain = strip(formatMonitor(result([waiting], { needs_input: 1 })));
    expect(plain).toContain("NEEDS YOU (1)");
    expect(plain).not.toContain("with @");
  });
});

// The rail splits Dormant into Working (its workers run), Shipping (its change
// is between CI and live) and Sleeping (a wait), and says under each row what
// that is. The snapshot splits the same way, from the server's `activity`.
describe("formatMonitor splits DORMANT as the rail does", () => {
  const dormant = (id: string, activity: any) => session({ id: `conversations_${id}`, title: id, work_state: "dormant", activity });

  test("sub-groups in the rail's order, each row with its under-line", () => {
    const out = strip(formatMonitor(result([
      dormant("sleeper", { state: "sleeping", flavor: "waiting", words: "waiting on @ashot" }),
      dormant("shipper", { state: "shipping", flavor: null, words: "CI running · #263" }),
      dormant("lead", { state: "working", flavor: null, words: "3 subagents · reviewing" }),
    ], { dormant: 3 })));
    const at = (s: string) => out.indexOf(s);
    expect(at("DORMANT (3)")).toBeGreaterThan(-1);
    expect(at("WORKING (1)")).toBeGreaterThan(at("DORMANT (3)"));
    expect(at("SHIPPING (1)")).toBeGreaterThan(at("WORKING (1)"));
    expect(at("SLEEPING (1)")).toBeGreaterThan(at("SHIPPING (1)"));
    expect(at("↳ 3 subagents · reviewing")).toBeGreaterThan(at("WORKING (1)"));
    expect(at("↳ CI running · #263")).toBeGreaterThan(at("SHIPPING (1)"));
    expect(at("↳ waiting on @ashot")).toBeGreaterThan(at("SLEEPING (1)"));
  });

  test("a server that sends no activity keeps one DORMANT list", () => {
    const out = strip(formatMonitor(result([dormant("old", undefined)], { dormant: 1 })));
    expect(out).toContain("DORMANT (1)");
    expect(out).not.toContain("SLEEPING");
    expect(out).not.toContain("↳");
  });
});

// A short id is a conversation id's first 7 chars, so two sessions can share
// one, and `cast read <short id>` opens whichever ranks first. The server
// sends each listed row the prefix that reaches it; the listing prints that.
describe("formatMonitor prints the ref that reaches each row", () => {
  test("a row whose short id is shared shows its longer prefix", () => {
    const out = strip(formatMonitor(result([session({ id: "jx71mcb0qea36qgd", short_id: "jx71mcb0" })]), { all: true }));
    expect(out).toContain("jx71mcb0  Ship the thing");
  });
  test("a row without one falls back to the short id", () => {
    const out = strip(formatMonitor(result([session({ id: "jx7solo0aaaaaaaa" })]), { all: true }));
    expect(out).toContain("jx7solo  Ship the thing");
  });
});
