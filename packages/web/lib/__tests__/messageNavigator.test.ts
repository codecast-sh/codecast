import { test, it, expect, describe } from "bun:test";
import { formatVaultReady } from "@codecast/shared/contracts";
import {
  buildNavigatorRows,
  filterNavigatorRows,
  hiddenRowsNoun,
  formatTimeAgo,
  sampleTicks,
  activeTickIndex,
  isStickyEligible,
  stickyPromptContent,
  stickyEligibleIds,
  pickStickyFallback,
  resolveStickyPrompt,
  mergeNavigatorSources,
  topVisibleIndexFromRects,
  resolveNavigatorCurrentId,
  navigatorReferenceIndex,
  shownCurrentId,
  navigatorHeaderLabels,
  countCommentsByMessage,
  matchIndex,
  matchSnippet,
  navigatorRowBody,
  resolveNavigatorAuthors,
} from "../messageNavigator";
import { stickyCommand } from "../../components/conversation/classify";
import { NAV_ROW_SNIPPET_CHARS } from "@codecast/convex/convex/userMessagesFilter";
import { formatSessionMessage } from "../../components/sessionMessage";
import { MID_WORK_REVIVE_MESSAGE } from "@codecast/shared/contracts";

const msg = (id: string, content: string, timestamp = 0) => ({ _id: id, content, timestamp });

const SESSION_WIRE = formatSessionMessage("jx7c6zk", "can you take the auth half?");
const TRIGGER_WIRE = '<scheduled-task title="Nightly audit">run the audit</scheduled-task>';

const MIXED = [
  msg("a", "fix the login bug"),
  msg("b", SESSION_WIRE),
  msg("c", "continue"),
  msg("d", "now add tests"),
  msg("e", TRIGGER_WIRE),
  msg("f", "   "),
];

describe("buildNavigatorRows", () => {
  test("numbering counts only user rows and skips hidden kinds and blanks", () => {
    const rows = buildNavigatorRows(MIXED);
    expect(rows.map((r) => [r._id, r.kind, r.originalIndex])).toEqual([
      ["a", "user", 0],
      ["b", "session", -1],
      ["c", "continue", -1],
      ["d", "user", 1],
      ["e", "schedule", -1],
    ]);
  });

  test("a bare continue nudge becomes a hidden row with an empty body", () => {
    const [row] = buildNavigatorRows([msg("c", "Continue!")]);
    expect(row.kind).toBe("continue");
    expect(row.display).toBe("");
  });

  test("session source resolves through the injected title lookup", () => {
    const [row] = buildNavigatorRows([msg("b", SESSION_WIRE)], null, (id) => (id === "jx7c6zk" ? "Auth fix" : null));
    expect(row.source).toBe("Auth fix");
    const [bare] = buildNavigatorRows([msg("b", SESSION_WIRE)]);
    expect(bare.source).toBe("jx7c6zk");
  });

  test("comment counts attach by message id", () => {
    const rows = buildNavigatorRows([msg("a", "hi"), msg("d", "there")], new Map([["d", 2]]));
    expect(rows.map((r) => r.commentCount)).toEqual([0, 2]);
  });

  test("slash commands keep the command label", () => {
    const [row] = buildNavigatorRows([msg("x", "<command-name>/commit</command-name>")]);
    expect(row.isCmd).toBe(true);
    expect(row.display).toBe("/commit");
  });

  test("a machine body that is a JSON wire payload shows the type in plain words", () => {
    const wire = formatSessionMessage(
      "review-ct39371",
      '{"type":"idle_notification","from":"review-ct39371","timestamp":1724800000}',
    );
    const [row] = buildNavigatorRows([msg("j", wire)]);
    expect(row.display).toBe("idle notification");
  });

  test("a machine body that only looks like JSON keeps the raw text", () => {
    const brace = "{not json at all";
    const [row] = buildNavigatorRows([msg("j2", formatSessionMessage("jx7c6zk", brace))]);
    expect(row.display).toBe(brace);
    const noType = '{"kind":"ping"}';
    const [row2] = buildNavigatorRows([msg("j3", formatSessionMessage("jx7c6zk", noType))]);
    expect(row2.display).toBe(noType);
  });

  test("a message of only zero width characters produces no row", () => {
    const rows = buildNavigatorRows([msg("z", "\u200B\u200B"), msg("ok", "real prompt")]);
    expect(rows.map((r) => r._id)).toEqual(["ok"]);
    expect(rows[0].originalIndex).toBe(0);
  });

  test("a trigger whose body starts with its title drops the source line", () => {
    const [row] = buildNavigatorRows([
      msg("t", '<scheduled-task title="Daily monitor: run X">Daily monitor: run X for the full protocol</scheduled-task>'),
    ]);
    expect(row.kind).toBe("schedule");
    expect(row.source).toBeUndefined();
    expect(row.display).toBe("Daily monitor: run X for the full protocol");
    const [kept] = buildNavigatorRows([msg("e", TRIGGER_WIRE)]);
    expect(kept.source).toBe("Nightly audit");
  });

  test("a command tag with an empty name falls back to the cleaned content", () => {
    const [row] = buildNavigatorRows([
      msg("cmd", "<command-name>/</command-name><command-args>build the thing</command-args>"),
    ]);
    expect(row.isCmd).toBe(true);
    expect(row.display).toBe("build the thing");
  });

  test("a row whose content reaches the server snippet cap is marked clipped", () => {
    const snippet = "y".repeat(NAV_ROW_SNIPPET_CHARS);
    const rows = buildNavigatorRows([msg("short", "hi"), msg("long", snippet), msg("wire", formatSessionMessage("jx7c6zk", snippet))]);
    expect(rows.map((r) => [r._id, r.clipped])).toEqual([["short", false], ["long", true], ["wire", true]]);
  });
});

describe("navigatorRowBody", () => {
  const snippet = "y".repeat(NAV_ROW_SNIPPET_CHARS);
  const full = `${snippet} and the rest of the prompt`;

  test("without a full body the snippet stands", () => {
    const [row] = buildNavigatorRows([msg("long", snippet)]);
    expect(navigatorRowBody(row, undefined)).toBe(row.display);
  });

  test("a full body runs through the same pipeline: context tags stripped, wire payloads humanized", () => {
    const [row] = buildNavigatorRows([msg("long", snippet)]);
    expect(navigatorRowBody(row, `${full}<system-reminder>noise</system-reminder>`)).toBe(full);
    const [wire] = buildNavigatorRows([msg("wire", formatSessionMessage("jx7c6zk", snippet))]);
    expect(navigatorRowBody(wire, formatSessionMessage("jx7c6zk", full))).toBe(full);
  });

  test("a full body that yields no row keeps the snippet", () => {
    const [row] = buildNavigatorRows([msg("long", snippet)]);
    expect(navigatorRowBody(row, "   ")).toBe(row.display);
  });
});

describe("hiddenRowsNoun", () => {
  test("precise when one kind, plural by count", () => {
    const rows = buildNavigatorRows([msg("1", SESSION_WIRE), msg("2", SESSION_WIRE)]).filter((r) => r.kind !== "user");
    expect(hiddenRowsNoun(rows)).toBe("sessions");
    expect(hiddenRowsNoun(rows.slice(0, 1))).toBe("session");
    const trigger = buildNavigatorRows([msg("3", TRIGGER_WIRE)]);
    expect(hiddenRowsNoun(trigger)).toBe("trigger");
  });

  test("other when kinds are mixed", () => {
    const rows = buildNavigatorRows(MIXED).filter((r) => r.kind !== "user");
    expect(hiddenRowsNoun(rows)).toBe("other");
  });
});

describe("filterNavigatorRows", () => {
  const rows = buildNavigatorRows(MIXED);

  test("hides the hidden kinds unless showHidden", () => {
    expect(filterNavigatorRows(rows, { search: "", showHidden: false }).map((r) => r._id)).toEqual(["a", "d"]);
    expect(filterNavigatorRows(rows, { search: "", showHidden: true }).map((r) => r._id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("search matches the display text and the source, case insensitive", () => {
    expect(filterNavigatorRows(rows, { search: "TESTS", showHidden: false }).map((r) => r._id)).toEqual(["d"]);
    expect(filterNavigatorRows(rows, { search: "jx7c6zk", showHidden: true }).map((r) => r._id)).toEqual(["b"]);
    expect(filterNavigatorRows(rows, { search: "nightly", showHidden: true }).map((r) => r._id)).toEqual(["e"]);
    expect(filterNavigatorRows(rows, { search: "jx7c6zk", showHidden: false })).toEqual([]);
  });
});

describe("matchSnippet", () => {
  const text = "Hard data on all three threads: PILOT MARKER: email_messages.metadata carries the experiment id for every send";

  test("a hit before the radius returns the text unchanged", () => {
    expect(matchSnippet(text, "three")).toBe(text);
    expect(matchSnippet(text, "HARD")).toBe(text);
  });

  test("a hit past the radius starts at a word boundary with an ellipsis", () => {
    const out = matchSnippet(text, "experiment");
    expect(out.startsWith("\u2026")).toBe(true);
    expect(out).toBe("\u2026MARKER: email_messages.metadata carries the experiment id for every send");
    // The slice starts on a word, never inside one.
    expect(text.includes(" " + out.slice(1))).toBe(true);
    expect(matchIndex(out, "experiment")).toBeGreaterThan(0);
  });

  test("no hit returns the text unchanged", () => {
    expect(matchSnippet(text, "nothing here")).toBe(text);
    expect(matchSnippet(text, "")).toBe(text);
    expect(matchIndex(text, "")).toBe(-1);
  });
});

describe("formatTimeAgo", () => {
  test("buckets by minute, hour and day", () => {
    const now = 1_000_000_000_000;
    expect(formatTimeAgo(now - 10_000, now)).toBe("now");
    expect(formatTimeAgo(now - 5 * 60_000, now)).toBe("5m");
    expect(formatTimeAgo(now - 3 * 3_600_000, now)).toBe("3h");
    expect(formatTimeAgo(now - 4 * 86_400_000, now)).toBe("4d");
  });
});

describe("sampleTicks", () => {
  const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ _id: String(i), i }));

  test("5 rows under the cap give one tick per row", () => {
    const ticks = sampleTicks(rowsOf(5), 24, 3);
    expect(ticks.map((t) => t.row.i)).toEqual([0, 1, 2, 3, 4]);
    expect(ticks.map((t) => t.active)).toEqual([false, false, false, true, false]);
  });

  test("200 rows sample to the cap, keeping first and last", () => {
    const ticks = sampleTicks(rowsOf(200), 24, 199);
    expect(ticks.length).toBe(24);
    expect(ticks[0].row.i).toBe(0);
    expect(ticks[23].row.i).toBe(199);
    expect(ticks[23].active).toBe(true);
    const idx = ticks.map((t) => t.row.i);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(idx[1]).toBe(Math.round((1 / 23) * 199));
  });

  test("a current row between sampled rows still lights the nearest tick", () => {
    for (const active of [1, 50, 101, 150, 198]) {
      const ticks = sampleTicks(rowsOf(200), 24, active);
      expect(ticks.filter((t) => t.active).length).toBe(1);
      const lit = ticks.find((t) => t.active)!.row.i;
      expect(Math.abs(lit - active)).toBeLessThanOrEqual(Math.ceil(199 / 23 / 2));
    }
  });

  test("a quiet author keeps ticks in a thread someone else dominates", () => {
    const you = new Set([0, 3, 8, 11, 17, 19, 20, 24, 25, 26, 160, 318, 452, 571, 618]);
    const rows = Array.from({ length: 626 }, (_, i) => ({ _id: String(i), i, who: you.has(i) ? "you" : "cam" }));
    const ticks = sampleTicks(rows, 72, -1, (r) => r.who);
    expect(ticks.length).toBe(72);
    const yours = ticks.filter((t) => t.row.who === "you").map((t) => t.row.i);
    expect(yours.length).toBeGreaterThanOrEqual(4);
    expect(yours[0]).toBe(0);
    expect(yours[yours.length - 1]).toBe(618);
    const idx = ticks.map((t) => t.row.i);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    expect(new Set(idx).size).toBe(72);
  });

  test("an author with fewer rows than the floor gets every one", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ _id: String(i), i, who: i === 150 || i === 290 ? "you" : "cam" }));
    const ticks = sampleTicks(rows, 24, 150, (r) => r.who);
    expect(ticks.filter((t) => t.row.who === "you").map((t) => t.row.i)).toEqual([150, 290]);
    expect(ticks.find((t) => t.active)!.row.i).toBe(150);
  });

  test("one author samples exactly as without authors", () => {
    const rows = rowsOf(200);
    expect(sampleTicks(rows, 24, 77, () => "you")).toEqual(sampleTicks(rows, 24, 77));
  });

  test("activeTickIndex prefers the current message, then scroll progress", () => {
    const rows = rowsOf(10);
    expect(activeTickIndex(rows, "7", 0)).toBe(7);
    expect(activeTickIndex(rows, "missing", 0.5)).toBe(5);
    expect(activeTickIndex(rows, null, 1)).toBe(9);
  });
});

describe("pickStickyFallback", () => {
  const user = (id: string, content: string, timestamp: number) => ({ _id: id, role: "user" as const, content, timestamp });
  const all = [
    user("p1", "first prompt", 100),
    user("p2", "second prompt", 200),
    user("n", "continue", 250),
    user("s", SESSION_WIRE, 260),
    user("p3", "third prompt", 300),
    user("p4", "fourth prompt", 400),
  ];

  test("picks the latest eligible prompt above the loaded window", () => {
    const loaded = new Set(["p3", "p4"]);
    expect(pickStickyFallback(all, loaded, 300)?.id).toBe("p2");
  });

  test("returns null when nothing sits above the window", () => {
    expect(pickStickyFallback(all, new Set(["p1", "p2", "p3", "p4"]), 100)).toBeNull();
    expect(pickStickyFallback([], new Set(), Infinity)).toBeNull();
    expect(pickStickyFallback(undefined, new Set(), Infinity)).toBeNull();
  });
});

describe("navigatorHeaderLabels", () => {
  test("splits human and hidden counts and formats the chip label", () => {
    const labels = navigatorHeaderLabels(buildNavigatorRows(MIXED));
    expect(labels.humanCount).toBe(2);
    expect(labels.hiddenCount).toBe(3);
    expect(labels.placeholder).toBe("Search 2 messages");
    expect(labels.chipLabel).toBe("3 other");
  });

  test("no hidden rows means no chip label, singular placeholder", () => {
    const labels = navigatorHeaderLabels(buildNavigatorRows([msg("a", "one prompt")]));
    expect(labels.hiddenCount).toBe(0);
    expect(labels.chipLabel).toBe("");
    expect(labels.placeholder).toBe("Search 1 message");
  });
});

describe("countCommentsByMessage", () => {
  test("counts per message id and skips entries without one", () => {
    const map = countCommentsByMessage([
      { message_id: "a" },
      { message_id: "a" },
      { message_id: "b" },
      { message_id: undefined },
    ]);
    expect(map?.get("a")).toBe(2);
    expect(map?.get("b")).toBe(1);
    expect(map?.size).toBe(2);
  });

  test("null summary stays null", () => {
    expect(countCommentsByMessage(null)).toBeNull();
    expect(countCommentsByMessage(undefined)).toBeNull();
  });
});

describe("pickStickyFallback against the top visible row", () => {
  const user = (id: string, content: string, timestamp: number) => ({ _id: id, role: "user" as const, content, timestamp });
  const all = [
    user("p1", "first prompt", 100),
    user("p2", "second prompt", 200),
    user("p3", "third prompt", 300),
  ];

  test("a window holding the opening prompt and the tail shows the latest prompt above the reader, not the opening one", () => {
    // Loaded: p1 (an early row stretching the window back) plus a tail of
    // replies and machine rows at 400+. Reading the tail, the window resolves
    // p1; p3 is later and still above, so it wins.
    const loaded = new Set(["p1", "reply-a", "reply-b"]);
    expect(pickStickyFallback(all, loaded, 450, 100)?.id).toBe("p3");
  });

  test("a loaded prompt newer than every unloaded one keeps its place", () => {
    expect(pickStickyFallback(all, new Set(["p3"]), 450, 300)).toBeNull();
  });

  test("prompts after the top visible row never claim it", () => {
    expect(pickStickyFallback(all, new Set(), 250)?.id).toBe("p2");
  });

  test("empty loaded window falls back to the latest prompt overall", () => {
    expect(pickStickyFallback(all, new Set(), Infinity)?.id).toBe("p3");
  });

  test("interruption notices never replace the last human prompt", () => {
    const notices = [
      "The user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background.",
      "<turn_aborted>user aborted</turn_aborted>",
      "<turn_aborted>user aborted",
      MID_WORK_REVIVE_MESSAGE,
    ].map((content, index) => user(`notice-${index}`, content, 400 + index));
    for (const notice of notices) {
      expect(isStickyEligible(notice.content)).toBe(false);
      expect(stickyPromptContent(notice.content)).toBeNull();
    }
    expect(pickStickyFallback([...all, ...notices], new Set(["reply"]), 500)?.id).toBe("p3");
    expect(pickStickyFallback(notices, new Set(), Infinity)).toBeNull();
  });
});

describe("resolveStickyPrompt", () => {
  const sticky = [2, 10, 25];

  test("latest sticky row at or above the top visible row", () => {
    expect(resolveStickyPrompt(sticky, 14, new Set([14, 15, 16]))).toEqual({ index: 10, hidden: false });
    expect(resolveStickyPrompt(sticky, 30, new Set([30]))).toEqual({ index: 25, hidden: false });
  });

  test("hides when the prompt row is itself visible", () => {
    expect(resolveStickyPrompt(sticky, 10, new Set([10, 11]))).toEqual({ index: 10, hidden: true });
  });

  test("null when the reader is above every prompt", () => {
    expect(resolveStickyPrompt(sticky, 1, new Set([1]))).toBeNull();
    expect(resolveStickyPrompt([], 5, new Set([5]))).toBeNull();
  });
});

describe("huddles-thread screenshot: opening prompt vs capped cache", () => {
  test("the transcript-top prompt becomes list #1 and the current row", () => {
    const cached = [
      msg("go", "go", 200),
      msg("e2e", "run the two-account livekt e2e - need to verify invites", 300),
    ];
    const loaded = [
      { _id: "startup", role: "user" as const, content: "there was this startup about 5 years ago", timestamp: 100 },
      { _id: "go", role: "user" as const, content: "go", timestamp: 200 },
      { _id: "e2e", role: "user" as const, content: "run the two-account livekt e2e - need to verify invites", timestamp: 300 },
    ];
    const sources = mergeNavigatorSources(cached, loaded);
    const rows = buildNavigatorRows(sources);
    expect(rows.filter((r) => r.kind === "user").map((r) => [r._id, r.originalIndex + 1])).toEqual([
      ["startup", 1],
      ["e2e", 2],
    ]);
    const timelineIds = ["startup", "reply", "go", "e2e"];
    const navIndices = [0, 2, 3];
    expect(resolveNavigatorCurrentId(navIndices, timelineIds, 0, null)).toBe("startup");
  });
});

describe("mergeNavigatorSources", () => {
  test("keeps cached order and prepends loaded prompts the scan cap dropped", () => {
    const cached = [
      msg("p2", "later prompt", 200),
      msg("p3", "newest prompt", 300),
    ];
    const loaded = [
      { _id: "p1", role: "user" as const, content: "opening prompt", timestamp: 100 },
      { _id: "p2", role: "user" as const, content: "later prompt", timestamp: 200 },
      { _id: "a1", role: "assistant" as const, content: "reply", timestamp: 150 },
    ];
    expect(mergeNavigatorSources(cached, loaded).map((m) => m._id)).toEqual(["p1", "p2", "p3"]);
  });

  test("prefers the loaded body when it is longer than the cached snippet", () => {
    const cached = [msg("p1", "opening", 100)];
    const loaded = [
      { _id: "p1", role: "user" as const, content: "opening prompt with the rest of the body", timestamp: 100 },
    ];
    expect(mergeNavigatorSources(cached, loaded)[0].content).toBe("opening prompt with the rest of the body");
  });

  test("does not admit tool-result echoes from the loaded window", () => {
    const cached = [msg("p1", "opening prompt", 100)];
    const loaded = [
      { _id: "tr", role: "user" as const, content: "", timestamp: 120, tool_results: [{ tool_use_id: "t1", content: "ok" }] },
    ];
    expect(mergeNavigatorSources(cached, loaded).map((m) => m._id)).toEqual(["p1"]);
  });
});

describe("topVisibleIndexFromRects", () => {
  const rows = [
    { index: 0, top: -80, bottom: -10 },
    { index: 1, top: -10, bottom: 90 },
    { index: 2, top: 90, bottom: 180 },
  ];

  test("the first row that intersects the viewport is current, even when it is the opening prompt", () => {
    const { topVisibleIndex, visible } = topVisibleIndexFromRects(rows, 0, 400);
    expect(topVisibleIndex).toBe(1);
    expect([...visible]).toEqual([1, 2]);
  });

  test("a row fully above the viewport is not visible", () => {
    const { topVisibleIndex, visible } = topVisibleIndexFromRects(rows, 100, 400);
    expect(topVisibleIndex).toBe(2);
    expect(visible.has(0)).toBe(false);
    expect(visible.has(1)).toBe(false);
  });
});

describe("resolveNavigatorCurrentId", () => {
  const ids = ["sys", "u1", "a1", "u2", "a2"];
  const nav = [1, 3];

  test("highlights the user prompt on screen at the top, not the previous one", () => {
    expect(resolveNavigatorCurrentId(nav, ids, 1, null)).toBe("u1");
    expect(resolveNavigatorCurrentId(nav, ids, 2, null)).toBe("u1");
    expect(resolveNavigatorCurrentId(nav, ids, 3, null)).toBe("u2");
  });

  test("uses the prompt above the loaded window when nothing in this window sits at or above the top", () => {
    expect(resolveNavigatorCurrentId([], ids, 0, "fallback")).toBe("fallback");
    expect(resolveNavigatorCurrentId(nav, ids, 0, "fallback")).toBe("fallback");
  });

  test("at the conversation start, content above the first prompt still highlights that prompt", () => {
    expect(resolveNavigatorCurrentId(nav, ids, 0, null)).toBe("u1");
  });

  test("stays on the opening prompt at scrollTop 0", () => {
    expect(resolveNavigatorCurrentId([0, 2], ["u1", "a1", "u2"], 0, null)).toBe("u1");
  });
});

const interruptionNotice = "The user interrupted the previous turn on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.";

const interruptionMessages = [
  interruptionNotice,
  `<turn_aborted>\n${interruptionNotice}\n</turn_aborted>`,
  "  <turn_aborted>\nuser aborted\n</turn_aborted>  ",
  `<turn_aborted>\n${interruptionNotice.slice(0, 100)}`,
];

// The sticky header surfaces what the human asked for. Trigger runs, spawned
// briefings and bare nudges are not that, whichever sticky source they reach
// through (timeline, cached user list, last-message fallback).
describe("stickyPromptContent", () => {
  it.each(interruptionMessages)("drops an automatic interruption notice: %s", (content) => {
    expect(stickyPromptContent(content)).toBeNull();
  });

  it("keeps a human prompt about an interruption", () => {
    const prompt = "I interrupted the previous turn. Please check which commands completed.";
    expect(stickyPromptContent(prompt)).toBe(prompt);
  });

  it("drops an injected trigger run", () => {
    const run = '<scheduled-task title="Market growth mandate — daily autonomous run" task-id="abc">\n# Market Growth Mandate\n\n**Goal: increase the match rate.**</scheduled-task>';
    expect(stickyPromptContent(run)).toBeNull();
  });

  it("drops a spawned run's opening briefing", () => {
    const spawned = "[Codecast Task: Growth audit]\nTask ID: abc\nMode: spawn\n\nAudit budget allocation across markets.";
    expect(stickyPromptContent(spawned)).toBeNull();
  });

  it("drops a decision answer, tagged or legacy, and keeps a prompt that merely opens with the word", () => {
    expect(stickyPromptContent('Decision: Approve\n<cast-decision id="d1" question="Set up the routine?"/>')).toBeNull();
    expect(stickyPromptContent("Decision: Approve")).toBeNull();
    const typed = "Decision: we go with the blue one.\nCan you update the note?";
    expect(stickyPromptContent(typed)).not.toBeNull();
  });

  it("drops a filled Vault request's wake line, whole or cut to a preview, and keeps a prompt about the Vault", () => {
    const ready = formatVaultReady({ short_id: "sec-4", name: "zz-stripe", kind: "key", vars: ["ZZ_STRIPE"] });
    expect(stickyPromptContent(ready)).toBeNull();
    expect(stickyPromptContent(ready.slice(0, 60))).toBeNull();
    expect(isStickyEligible(ready)).toBe(false);
    expect(stickyPromptContent("Vault: zz-stripe is ready? check it")).not.toBeNull();
  });

  it("drops a bare nudge", () => {
    expect(stickyPromptContent("continue")).toBeNull();
    expect(stickyPromptContent("go")).toBeNull();
  });

  it("keeps a real prompt", () => {
    expect(stickyPromptContent("fix the login bug")).toBe("fix the login bug");
  });
});

// A slash command is the human steering their client, not asking the agent.
// Its stored form is tag soup, so a sticky that only strips tags painted
// "/model model opus" as the prompt.
describe("stickyPromptContent: client commands", () => {
  const invocation = "<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>opus</command-args>";

  it("drops a slash command invocation", () => {
    expect(stickyPromptContent(invocation)).toBeNull();
    expect(isStickyEligible(invocation)).toBe(false);
  });

  it("drops a typed slash command and its output", () => {
    expect(stickyPromptContent("/model opus")).toBeNull();
    expect(stickyPromptContent("/compact")).toBeNull();
    expect(stickyPromptContent("<local-command-stdout>Set model to opus</local-command-stdout>")).toBeNull();
  });

  it("drops the legacy stripped form older syncs persisted", () => {
    expect(stickyPromptContent("model\n/model\nopus")).toBeNull();
  });

  it("drops `!` bash mode input and output", () => {
    expect(stickyPromptContent("<bash-input>git status</bash-input>")).toBeNull();
    expect(stickyPromptContent("<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>")).toBeNull();
  });

  it("keeps an ask that opens with a pasted path", () => {
    const ask = "/Users/ashot/shot.png look at this";
    expect(stickyPromptContent(ask)).toBe(ask);
  });
});

// A custom command ("/deploy") lands as its invocation plus, in the same batch,
// the command file's body with no markers. The body read as a typed prompt and
// headed the sticky with the command's instructions.
describe("slash command with an expanded body", () => {
  const invocation = "<command-message>deploy</command-message>\n<command-name>/deploy</command-name>\n<command-args>web only</command-args>";
  const body = "Ship the main checkout as it stands: every uncommitted change in it is committed to main, pushed, and deployed everywhere the repo deploys. ".repeat(3);
  const msgs = [
    { _id: "p1", role: "user", content: "fix the login bug", timestamp: 100 },
    { _id: "cmd", role: "user", content: invocation, timestamp: 1000 },
    { _id: "body", role: "user", content: body, timestamp: 1000 },
  ];

  it("makes the invocation sticky and never the body", () => {
    const ids = stickyEligibleIds(msgs);
    expect([...ids].sort()).toEqual(["cmd", "p1"]);
    expect(pickStickyFallback(msgs, new Set(), Infinity)?.id).toBe("cmd");
  });

  it("pairs them when the cached list holds the body first", () => {
    const bodyFirst = [msgs[0], msgs[2], msgs[1]];
    expect([...stickyEligibleIds(bodyFirst)].sort()).toEqual(["cmd", "p1"]);
    expect(buildNavigatorRows(bodyFirst).map((r) => r._id)).toEqual(["p1", "cmd"]);
  });

  it("keeps a long prompt typed well after a command", () => {
    const later = [msgs[1], { _id: "typed", role: "user", content: body, timestamp: 60_000 }];
    expect(stickyEligibleIds(later).has("typed")).toBe(true);
    expect(stickyEligibleIds(later).has("cmd")).toBe(false);
  });

  it("lists the command once in the navigator, with its args", () => {
    const rows = buildNavigatorRows(msgs);
    expect(rows.map((r) => [r._id, r.display])).toEqual([["p1", "fix the login bug"], ["cmd", "/deploy web only"]]);
  });

  it("names the command for the sticky body", () => {
    expect(stickyCommand(invocation)).toEqual({ cmdName: "deploy", args: "web only" });
    expect(stickyCommand("fix the login bug")).toBeNull();
  });
});

describe("resolveNavigatorAuthors", () => {
  const people: Record<string, { name: string; image?: string }> = {
    u_jason: { name: "Jason Benn", image: "https://x/jason.png" },
    u_cam: { name: "Cam" },
    u_ashot: { name: "Ashot Petrosian" },
  };
  const lookup = (id: string) => people[id];
  const from = (id: string, content: string, user?: string) => ({ ...msg(id, content), ...(user ? { from_user_id: user } : {}) });
  const authorsOf = (rows: ReturnType<typeof buildNavigatorRows>, viewerId = "u_jason") =>
    resolveNavigatorAuthors(rows, { ownerId: "u_jason", ownerName: "Jason Benn", viewerId, lookup });

  test("a thread only its owner wrote names nobody", () => {
    const a = authorsOf(buildNavigatorRows([from("a", "fix it", "u_jason"), from("b", "now tests")]));
    expect(a.attributed).toBe(false);
    expect(a.authors.map((x) => [x.label, x.count])).toEqual([["You", 2]]);
  });

  test("a teammate's direct send is theirs: by account, and by the wrapper's name", () => {
    const rows = buildNavigatorRows([
      from("a", "fix it", "u_jason"),
      from("b", '<user-message from="Cam">\nI think it would be great', "u_cam"),
      from("c", '<user-message from="Cam">\nidk\n</user-message>'),
      from("d", "ship it", "u_jason"),
    ]);
    const a = authorsOf(rows);
    expect(a.attributed).toBe(true);
    expect(rows.map((r) => a.byRow.get(r._id)?.label)).toEqual(["You", "Cam", "Cam", "You"]);
    // The wrapper-only row joins Cam's account rather than standing apart.
    expect(a.authors.map((x) => [x.key, x.count, x.tone])).toEqual([["u_jason", 2, 0], ["u_cam", 2, 1]]);
  });

  test("the viewer is the unmarked voice; everyone else is colored in the order they first wrote", () => {
    const rows = buildNavigatorRows([
      from("a", '<user-message from="Aivery">\nNew scenario'),
      from("b", "plain owner row"),
      from("c", "typed by ashot", "u_ashot"),
    ]);
    const a = authorsOf(rows, "u_ashot");
    expect(a.authors.map((x) => [x.label, x.tone])).toEqual([["You", 0], ["Aivery", 1], ["Jason", 2]]);
  });

  test("a viewer who wrote nothing leaves the owner unmarked", () => {
    const rows = buildNavigatorRows([from("a", "owner row", "u_jason"), from("b", "hi", "u_cam")]);
    const a = authorsOf(rows, "u_ashot");
    expect(a.authors.map((x) => [x.label, x.tone])).toEqual([["Jason", 0], ["Cam", 1]]);
  });

  test("rows say first names, and the whole name when two people share one", () => {
    const people2: Record<string, { name: string }> = { u_a: { name: "Sam Ito" }, u_b: { name: "Sam Ray" }, u_c: { name: "Ashot Petrosian" } };
    const rows = buildNavigatorRows([from("a", "draft the brief", "u_a"), from("b", "check the numbers", "u_b"), from("c", "ship the fix", "u_c")]);
    const a = resolveNavigatorAuthors(rows, { ownerId: "u_c", lookup: (id) => people2[id] });
    expect(a.authors.map((x) => x.label)).toEqual(["Ashot", "Sam Ito", "Sam Ray"]);
  });

  test("a thread only a teammate wrote in is still attributed: the owner did not write it", () => {
    const a = authorsOf(buildNavigatorRows([from("a", '<user-message from="Cam">\nidk\n</user-message>', "u_cam")]));
    expect(a.attributed).toBe(true);
    expect(a.authors.map((x) => [x.label, x.tone])).toEqual([["Cam", 1]]);
  });

  test("an account nobody can name, with no wrapper, is not passed off as the owner", () => {
    const rows = buildNavigatorRows([from("a", "hello", "u_stranger")]);
    expect(authorsOf(rows).byRow.get("a")?.name).toBe("Someone");
  });

  test("machine rows have no author", () => {
    const rows = buildNavigatorRows([from("a", SESSION_WIRE, "u_ashot"), from("b", "mine", "u_jason")]);
    const a = authorsOf(rows);
    expect(a.byRow.has("a")).toBe(false);
    expect(a.attributed).toBe(false);
  });

  test("filtering narrows to one person, and a search for a name finds what they sent", () => {
    const rows = buildNavigatorRows([
      from("a", "fix it", "u_jason"),
      from("b", '<user-message from="Cam">\nbroker calls', "u_cam"),
    ]);
    const authors = authorsOf(rows);
    expect(filterNavigatorRows(rows, { search: "", showHidden: false, authors, authorKey: "u_cam" }).map((r) => r._id)).toEqual(["b"]);
    expect(filterNavigatorRows(rows, { search: "cam", showHidden: false, authors }).map((r) => r._id)).toEqual(["b"]);
    expect(filterNavigatorRows(rows, { search: "you", showHidden: false, authors }).map((r) => r._id)).toEqual(["a"]);
  });

  test("the sender survives merging the loaded window into the cache", () => {
    const merged = mergeNavigatorSources([], [{ _id: "x", role: "user", content: "hi", timestamp: 1, from_user_id: "u_cam" }]);
    expect(merged[0].from_user_id).toBe("u_cam");
  });

  test("a message the viewer just sent is theirs while it has no account on it", () => {
    const merged = mergeNavigatorSources([{ _id: "a", content: "owner row", timestamp: 0, from_user_id: "u_jason" }], [{ _id: "stub", role: "user", content: "on it", timestamp: 1, _isOptimistic: true }]);
    const rows = buildNavigatorRows(merged);
    const a = resolveNavigatorAuthors(rows, { ownerId: "u_jason", viewerId: "u_ashot", lookup });
    expect(a.byRow.get("stub")?.label).toBe("You");
  });
});

describe("navigatorReferenceIndex", () => {
  // Timeline: prompt 0, reply 1, prompt 2, reply 3, prompt 4 (newest), reply 5.
  const navIndices = [0, 2, 4];
  const timelineIds = ["p0", "r1", "p2", "r3", "p4", "r5"];

  test("mid-feed, the prompt at or above the top visible row is current", () => {
    const idx = navigatorReferenceIndex(3, new Set([3, 4, 5]), false);
    expect(resolveNavigatorCurrentId(navIndices, timelineIds, idx, null)).toBe("p2");
  });

  test("at the end of the feed, the newest prompt on screen is current", () => {
    const idx = navigatorReferenceIndex(3, new Set([3, 4, 5]), true);
    expect(resolveNavigatorCurrentId(navIndices, timelineIds, idx, null)).toBe("p4");
  });
});

describe("shownCurrentId", () => {
  const rows = [{ _id: "p1" }, { _id: "p2" }, { _id: "s1" }, { _id: "p3" }, { _id: "s2" }];
  const humans = rows.filter((r) => r._id.startsWith("p"));

  test("a shown current row highlights itself", () => {
    expect(shownCurrentId(rows, humans, "p3")).toBe("p3");
  });

  test("a hidden session message after the last prompt hands the highlight to that prompt", () => {
    expect(shownCurrentId(rows, humans, "s2")).toBe("p3");
    expect(shownCurrentId(rows, humans, "s1")).toBe("p2");
  });

  test("nothing shown at or before the current row highlights nothing", () => {
    expect(shownCurrentId(rows, [{ _id: "p3" }], "p2")).toBeNull();
    expect(shownCurrentId(rows, humans, null)).toBeNull();
  });
});

test("scrolling reuses the navigator's message positions", () => {
  let reads = 0;
  const rows = Array.from({ length: 200 }, (_, i) => ({ get _id() { reads++; return String(i); } }));
  for (let i = 0; i < 100; i++) expect(activeTickIndex(rows, "199", i / 100)).toBe(199);
  expect(reads).toBe(200);
  expect(activeTickIndex([{ _id: "same" }, { _id: "same" }], "same", 1)).toBe(0);
  expect(activeTickIndex([...rows].reverse(), "199", 0)).toBe(0);
});

test("moving the active tick reuses author-balanced sample positions", () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i }));
  let reads = 0;
  const author = (row: { id: number }) => { reads++; return String(row.id % 3); };
  const first = sampleTicks(rows, 20, 0, author).map(t => t.row.id);
  for (let i = 1; i < 100; i++) expect(sampleTicks(rows, 20, i, author).map(t => t.row.id)).toEqual(first);
  expect(reads).toBe(200);
  expect(sampleTicks(rows, 10, 100, author)).toHaveLength(10);
});

test("finding an early sticky prompt does not scan the rest of a long transcript", () => {
  let reads = 0;
  const indices = new Proxy(Array.from({ length: 1024 }, (_, i) => i * 3), { get(target, key, receiver) {
    if (typeof key === "string" && /^\d+$/.test(key)) reads++;
    return Reflect.get(target, key, receiver);
  } });
  expect(resolveStickyPrompt(indices, 1, new Set([0]))).toEqual({ index: 0, hidden: true });
  expect(reads).toBeLessThan(20);
  expect(resolveStickyPrompt(indices, 3070, new Set())).toEqual({ index: 3069, hidden: false });
  expect(resolveStickyPrompt(indices, -1, new Set())).toBeNull();
});

test("filtered-list highlighting reuses row membership while scrolling", () => {
  let reads = 0;
  const rows = Array.from({ length: 200 }, (_, i) => ({ get _id() { reads++; return String(i); } }));
  const shown = rows.filter((_, i) => i % 2 === 0);
  expect(shownCurrentId(rows, shown, "199")).toBe("198");
  reads = 0;
  for (let i = 0; i < 20; i++) expect(shownCurrentId(rows, shown, "199")).toBe("198");
  expect(reads).toBeLessThan(100);
  expect(shownCurrentId(rows, [rows[199]], "199")).toBe("199");
});
