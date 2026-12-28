import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseDecideOption, parseImpact, pickDecisionTarget, looksLikeDecisionId, describeResolution, formatDecisionList, notOpenMessage, formatAge, formatSpan, isStaleDecision, parseAnswerSpec, parseDecideSpec, parseOptionBodyArg, parseOptionPageArg, pageRefToSlug, attachOptionPages, formatAnsweredList, formatCalibration, answeredVerdict, printPreview, type DecideOption, type DecisionRow } from "./decideCommand.js";
import { parseAnsweredSince } from "./decideStale.js";

describe("cast decide option parsing", () => {
  it("keeps a bare label as a label", () => {
    expect(parseDecideOption("Approve")).toEqual({ label: "Approve" });
  });

  it("splits 'label :: what happens' into label and consequence", () => {
    expect(parseDecideOption("Approve :: frees the last migration")).toEqual({
      label: "Approve",
      description: "frees the last migration",
    });
  });

  it("tolerates missing spaces around the separator", () => {
    expect(parseDecideOption("Path wins::stable across edits")).toEqual({
      label: "Path wins",
      description: "stable across edits",
    });
  });

  it("ignores a trailing separator with no consequence after it", () => {
    expect(parseDecideOption("Hold ::")).toEqual({ label: "Hold" });
  });

  it("only splits on the FIRST separator, so a consequence may contain one", () => {
    expect(parseDecideOption("Ship :: a :: b")).toEqual({
      label: "Ship",
      description: "a :: b",
    });
  });
});

const row = (over: Partial<DecisionRow>): DecisionRow => ({
  id: "k57abcdefghijklmnopqrstuv",
  question: "Which schema wins?",
  options: [{ label: "Frontmatter" }, { label: "Path", description: "stable across edits" }],
  blocking: true,
  status: "pending",
  created_at: 1,
  ...over,
});

describe("cast decide --impact", () => {
  it("reads the score and its why, the same \"a :: b\" shape as an option", () => {
    expect(parseImpact("4 :: the release waits on it")).toEqual({ impact: 4, impact_reason: "the release waits on it" });
    expect(parseImpact("2")).toEqual({ impact: 2 });
  });
  it("refuses a score off the 1-5 scale", () => {
    for (const bad of ["0", "6", "3.5", "high", ""]) expect(() => parseImpact(bad)).toThrow("whole number from 1 to 5");
  });
});

describe("cast decide --until", () => {
  it("ls and show say an open card's time, and a closed card's no more", () => {
    const until = { at: 10_000_000_000_000, then: "The booking lapses." };
    expect(formatDecisionList([row({ until })], 2)).toContain("Without an answer: The booking lapses.");
    expect(formatDecisionList([row({ until, status: "answered", answer_index: 0 })], 2)).not.toContain("Without an answer");
  });
});

describe("cast decide edit/cancel target", () => {
  it("an explicit id always wins", () => {
    expect(pickDecisionTarget([], "k57abcdefghijklmnopqrstuv")).toEqual({ id: "k57abcdefghijklmnopqrstuv" });
  });

  it("acts on the session's one open decision when no id is given", () => {
    const rows = [row({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", status: "answered", answer_index: 1 }), row({})];
    expect(pickDecisionTarget(rows)).toEqual({ id: "k57abcdefghijklmnopqrstuv" });
  });

  it("refuses to guess between several open decisions and lists them", () => {
    const rows = [row({ id: "aaaaaaaaaaaaaaaaaaaaaaaa", question: "A?" }), row({ id: "bbbbbbbbbbbbbbbbbbbbbbbb", question: "B?" })];
    const out = pickDecisionTarget(rows);
    expect("error" in out).toBe(true);
    expect((out as any).error).toContain("2 open decisions");
    expect((out as any).error).toContain("aaaaaaaaaaaaaaaaaaaaaaaa  A?");
  });

  it("explains how the latest decision was resolved when none is open", () => {
    const rows = [row({ status: "answered", answer_index: 1 })];
    expect((pickDecisionTarget(rows) as any).error).toContain("answered: Path");
  });

  it("points at posting one when the session never asked", () => {
    expect((pickDecisionTarget([]) as any).error).toContain("Post one with");
  });
});

describe("cast decide id shape", () => {
  it("accepts a Convex id and rejects prose or a subcommand word", () => {
    expect(looksLikeDecisionId("k57abcdefghijklmnopqrstuv")).toBe(true);
    expect(looksLikeDecisionId("edit")).toBe(false);
    expect(looksLikeDecisionId("Which schema wins?")).toBe(false);
    expect(looksLikeDecisionId(undefined)).toBe(false);
  });
});

describe("cast decide ls formatting", () => {
  it("names the answer label, marks the chosen option, and flags advisory", () => {
    const text = formatDecisionList([
      row({ status: "answered", answer_index: 1, blocking: false, default_option: 0 }),
    ]);
    expect(text).toContain("answered: Path  (advisory)");
    expect(text).toContain("✓ 2. Path: stable across edits");
    expect(text).not.toContain("→ 1.");
  });

  it("says who parked an open decision, on what, and why, so an agent does not ask it again", () => {
    const text = formatDecisionList([row({ parks: [{ by: "Ada", on: { kind: "task", ref: "ct-12", title: "Pricing experiment" }, note: "waiting for the pricing experiment" }] })]);
    expect(text).toContain("parked by Ada until ct-12 finishes (Pricing experiment): waiting for the pricing experiment");
  });

  it("marks the default of an open advisory decision", () => {
    const now = 1 + 5 * 60_000;
    const text = formatDecisionList([row({ blocking: false, default_option: 0 })], now);
    expect(text).toContain("→ 1. Frontmatter");
    expect(text).toContain("still open, asked 5m ago  (advisory)");
  });

  it("describes a free-text answer and a withdrawal", () => {
    expect(describeResolution(row({ status: "answered", answer_text: "neither, merge them" }))).toBe("answered: neither, merge them");
    expect(describeResolution(row({ status: "withdrawn" }))).toBe("withdrawn");
  });

  it("refuses an answer to a card still with its readers without telling the agent to act on an answer", () => {
    const text = notOpenMessage(row({ status: "checking" }));
    expect(text).toContain("still with its readers");
    expect(text).toContain("nothing was recorded");
    expect(text).not.toContain("Act on that answer");
    expect(notOpenMessage(row({ status: "answered", answer_text: "ship" }))).toContain("Act on that answer");
  });

  it("shows how far the session has run past an open ask", () => {
    const now = 1 + 30 * 60_000;
    const text = formatDecisionList([row({ messages_since: 12 })], now);
    expect(text).toContain("still open, asked 30m ago, 12 messages since");
    expect(text).not.toContain("moved past");
  });

  it("nudges cleanup when an open ask has gone stale, and only then", () => {
    const now = 1 + 3 * 60 * 60_000;
    const stale = formatDecisionList([row({})], now);
    expect(stale).toContain("cast decide cancel <id>");

    const fresh = formatDecisionList([row({})], 1 + 10 * 60_000);
    expect(fresh).not.toContain("cast decide cancel <id>");

    // A resolved row never counts as stale, however old.
    const resolved = formatDecisionList([row({ status: "withdrawn" })], now);
    expect(resolved).not.toContain("cast decide cancel <id>");
  });
});

describe("decision staleness", () => {
  it("goes stale on age or on conversation drift, pending rows only", () => {
    expect(isStaleDecision(row({}), 1 + 60_000)).toBe(false);
    expect(isStaleDecision(row({}), 1 + 3 * 60 * 60_000)).toBe(true);
    expect(isStaleDecision(row({ messages_since: 40 }), 1 + 60_000)).toBe(true);
    expect(isStaleDecision(row({ status: "answered", messages_since: 40 }), 1 + 3 * 60 * 60_000)).toBe(false);
  });

  it("formats ages coarsely", () => {
    expect(formatAge(20_000)).toBe("just now");
    expect(formatAge(5 * 60_000)).toBe("5m ago");
    expect(formatAge(3 * 60 * 60_000)).toBe("3h ago");
    expect(formatAge(50 * 60 * 60_000)).toBe("2d ago");
    expect(formatSpan(20_000)).toBe("under 1m");
    expect(formatSpan(3 * 60 * 60_000)).toBe("3h");
    // A time ahead rounds to nearest: a 7-day keep that began a minute ago is "7d", not "6d".
    expect(formatSpan(7 * 86_400_000 - 60_000)).toBe("6d");
    expect(formatSpan(7 * 86_400_000 - 60_000, Math.round)).toBe("7d");
  });
});

describe("cast decide answer parsing (W2)", () => {
  const isId = looksLikeDecisionId;
  it("single takes one 1-based number and rejects lists", () => {
    expect(parseAnswerSpec("single", "2", [], 3)).toEqual({ answer_index: 1 });
    expect(() => parseAnswerSpec("single", "1,2", [], 3)).toThrow(/one option/);
    expect(() => parseAnswerSpec("single", "4", [], 3)).toThrow(/not an option/);
  });
  it("multi takes a comma list, rank an ordered list, form key=value pairs", () => {
    expect(parseAnswerSpec("multi", "1,3", [], 3)).toEqual({ answer_json: [0, 2], answer_index: 0 });
    expect(parseAnswerSpec("rank", "2>1>3", [], 3)).toEqual({ answer_json: [1, 0, 2], answer_index: 1 });
    expect(() => parseAnswerSpec("rank", "2", [], 3)).toThrow(/at least two/);
    const fields = [
      { key: "env", label: "Env", type: "select" as const, options: ["dev", "prod"] },
      { key: "n", label: "N", type: "number" as const },
      { key: "ok", label: "Ok", type: "bool" as const },
      { key: "note", label: "Note", type: "text" as const },
    ];
    expect(parseAnswerSpec("form", undefined, ["env=prod", "n=3", "ok=true", "note=42"], undefined, fields)).toEqual({
      answer_json: { env: "prod", n: 3, ok: true, note: "42" },
    });
    expect(() => parseAnswerSpec("form", undefined, ["n=lots"], undefined, fields)).toThrow(/must be a number/);
    expect(() => parseAnswerSpec("form", undefined, ["ok=yes"], undefined, fields)).toThrow(/true or false/);
    expect(() => parseAnswerSpec("form", undefined, [])).toThrow(/--form/);
  });
  it("sd-N short ids count as decision ids", () => {
    expect(isId("sd-12")).toBe(true);
    expect(isId("edit")).toBe(false);
  });
  it("a spec parses string options and validates kind and form", () => {
    const spec = parseDecideSpec(JSON.stringify({ question: "Q", kind: "multi", options: ["A :: a", { label: "B", cost: "1d" }] }));
    expect(spec.options).toEqual([{ label: "A", description: "a" }, { label: "B", cost: "1d" }]);
    expect(() => parseDecideSpec(JSON.stringify({ kind: "weird" }))).toThrow(/kind/);
    expect(() => parseDecideSpec(JSON.stringify({ form: { fields: [] } }))).toThrow(/form.fields/);
    expect(() => parseDecideSpec("not json")).toThrow(/JSON/);
  });
  it("--option-body takes n=file", () => {
    expect(parseOptionBodyArg("2=why.md")).toEqual({ index: 1, file: "why.md" });
    expect(() => parseOptionBodyArg("why.md")).toThrow(/n=file/);
  });
});

// Option pages (the-line.md L6): `--option-page n=file|slug|url` and `page`
// on a spec option. A file publishes through the report path, once per
// option; an existing slug or url attaches as its slug.
describe("cast decide option pages (the-line.md L6)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "decide-pages-"));
  const fileA = path.join(dir, "mockup-a.html");
  fs.writeFileSync(fileA, "<h1>A</h1>");

  it("--option-page takes n=file, like --option-body", () => {
    expect(parseOptionPageArg("2=mockup-b.html")).toEqual({ index: 1, file: "mockup-b.html" });
    expect(() => parseOptionPageArg("mockup.html")).toThrow(/--option-page expects n=file/);
  });

  it("a codecast page url or a bare slug is an existing page; a file on disk is not", () => {
    expect(pageRefToSlug("https://codecast.sh/a/abc123xyz")).toBe("abc123xyz");
    expect(pageRefToSlug("https://codecast.sh/a/abc123xyz?v=2")).toBe("abc123xyz");
    expect(pageRefToSlug("abc123xyz")).toBe("abc123xyz");
    expect(pageRefToSlug("mockup-b.html")).toBeNull();
    expect(pageRefToSlug(fileA)).toBeNull();
  });

  it("publishes a file once per option through the given publish path, keeps a slug ref, and strips spec `page`", async () => {
    const published: string[] = [];
    const publish = async (file: string) => {
      published.push(file);
      return { slug: `slug-${published.length}`, url: `https://codecast.sh/a/slug-${published.length}` };
    };
    const optionList: DecideOption[] = [{ label: "A" }, { label: "B", page: "https://codecast.sh/a/existing1" }, { label: "C" }];
    const urls = await attachOptionPages(optionList, [`1=${fileA}`], publish);
    expect(published).toEqual([fileA]);
    expect(optionList[0]).toEqual({ label: "A", page_slug: "slug-1" });
    expect(optionList[1]).toEqual({ label: "B", page_slug: "existing1" });
    expect(optionList[2]).toEqual({ label: "C" });
    expect(urls).toEqual({ 0: "https://codecast.sh/a/slug-1" });
    // The wire shape carries page_slug only: no `page`, no `page_url`.
    for (const o of optionList) expect(Object.keys(o).every((k) => k !== "page" && k !== "page_url")).toBe(true);
  });

  it("a flag names the option by number and refuses one that does not exist or a file that is missing", async () => {
    const publish = async () => ({ slug: "x", url: "u" });
    await expect(attachOptionPages([{ label: "A" }, { label: "B" }], ["3=" + fileA], publish)).rejects.toThrow(/no option 3/);
    await expect(attachOptionPages([{ label: "A" }, { label: "B" }], ["1=" + path.join(dir, "missing.html")], publish)).rejects.toThrow(/no such file or page/);
  });

  it("a flag wins over the spec's page for the same option", async () => {
    const publish = async (file: string) => ({ slug: "fromfile", url: `u:${file}` });
    const optionList: DecideOption[] = [{ label: "A", page: "specslug1" }, { label: "B" }];
    await attachOptionPages(optionList, [`1=${fileA}`], publish);
    expect(optionList[0].page_slug).toBe("fromfile");
  });

  it("ls prints an option's page url, and --mine has its own empty line", () => {
    const out = formatDecisionList([row({ options: [{ label: "A", page_slug: "s1", page_url: "https://codecast.sh/a/s1" }, { label: "B" }] })], 1);
    expect(out).toContain("1. A");
    expect(out).toContain("page: https://codecast.sh/a/s1");
    expect(out.split("page:").length).toBe(2);
    expect(formatDecisionList([], 1, "No pending decisions held by you.")).toBe("No pending decisions held by you.");
  });

  it("a spec option may carry page", () => {
    const spec = parseDecideSpec(JSON.stringify({ options: [{ label: "A", page: "mockup-a.html" }, "B"] }));
    expect(spec.options?.[0].page).toBe("mockup-a.html");
  });
});

// The wire for `cast decide ls --mine` (the-line.md L10): the flag rides to
// /cli/decide as `mine: true`. The transport is faked (globalThis.fetch), so
// the real decideApi shapes the request.
describe("cast decide ls --mine on the wire", () => {
  const SITE = "https://x.test";
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  let logs: string[] = [];
  const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any;

  beforeEach(() => {
    calls.length = 0;
    logs = [];
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
      const path = String(url).slice(SITE.length);
      const { api_token: _token, ...body } = JSON.parse(String(init.body));
      calls.push({ path, body });
      return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
    }) as typeof fetch;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
  });

  async function run(...argv: string[]) {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", ...argv]);
  }

  it("posts mine: true and prints the empty line for decisions held by you", async () => {
    await run("ls", "--mine");
    expect(calls).toEqual([{ path: "/cli/decide", body: { action: "ls", session_id: "s1", mine: true } }]);
    expect(logs.join("\n")).toContain("No pending decisions held by you.");
    calls.length = 0;
    await run("ls");
    expect(calls[0].body).toEqual({ action: "ls", session_id: "s1" });
  });
});

// A person at a plain shell answers with no session (decisions-as-documents.md
// D2). The request must omit session_id rather than send null: the route's
// validator takes a string or nothing, and null parked every terminal answer.
describe("cast decide answer from a plain shell on the wire", () => {
  const SITE = "https://x.test";
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => null } as any;

  beforeEach(() => {
    calls.length = 0;
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
      const path = String(url).slice(SITE.length);
      const { api_token: _token, ...body } = JSON.parse(String(init.body));
      calls.push({ path, body });
      if (path === "/cli/decide/show") {
        return new Response(JSON.stringify({ decision: { short_id: "sd-1", kind: "single", options: [{ label: "A" }, { label: "B" }], status: "pending" } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, short_id: "sd-1", answer_label: "A", answered_by: { kind: "user", id: "u1" } }), { status: 200 });
    }) as typeof fetch;
    console.log = () => {};
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
  });

  it("omits session_id when no session is detected", async () => {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", "answer", "sd-1", "1"]);
    const answer = calls.find((c) => c.path === "/cli/decide/answer");
    expect(answer).toBeDefined();
    expect("session_id" in answer!.body).toBe(false);
    expect(answer!.body.answer_index).toBe(0);
  });

  // tr-39404 and tr-44799 gate on this read; a precheck runs under the daemon, where no session is detected.
  it("shows a decision with no session", async () => {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", "show", "sd-1"]);
    expect(calls).toEqual([{ path: "/cli/decide/show", body: { decision_id: "sd-1" } }]);
  });
});

describe("cast decide show names its task's status now", () => {
  const SITE = "https://x.test";
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
  });

  // Polish round 7: sd-5132 printed "(at in_review)", the station it was posted at, for a task long done.
  it("prints the task's current status, not the one the card was posted at", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      decision: { short_id: "sd-1", kind: "single", options: [{ label: "A" }], status: "answered", station: "in_review" },
      task: { short_id: "ct-9", title: "Ship it", status: "done" },
    }), { status: 200 })) as unknown as typeof fetch;
    const out: string[] = [];
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any);
    await program.parseAsync(["node", "cast", "decide", "show", "sd-1"]);
    const line = out.find((l) => l.includes("ct-9"))!;
    expect(line).toContain("Ship it (done)");
    expect(line).not.toContain("in_review");
  });

  // Polish round 8: a CLI-edit card's "CI files it edits" and the reviewer's question never printed.
  it("prints the card's context", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      decision: { short_id: "sd-1", kind: "single", options: [{ label: "A" }], status: "pending", context_md: "CI files it edits: .github/workflows/ci.yml\n\nShould CI run it?" },
    }), { status: 200 })) as unknown as typeof fetch;
    const out: string[] = [];
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any);
    await program.parseAsync(["node", "cast", "decide", "show", "sd-1"]);
    expect(out).toContain("  CI files it edits: .github/workflows/ci.yml");
    expect(out).toContain("  Should CI run it?");
  });

  // Dec 28 2026: three sessions read a card to learn whom it asks, and no line said.
  it.each([
    ["pending", ["Sam"], "  asks: Sam"],
    ["checking", ["Sam", "Jo"], "  asks: Sam, Jo"],
    ["answered", ["Sam"], "  asked: Sam"],
  ])("names the people a %s card asks", async (status, names, line) => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      decision: { short_id: "sd-1", kind: "single", options: [{ label: "A" }], status },
      asked_users: names.map((name) => ({ _id: name, name })),
    }), { status: 200 })) as unknown as typeof fetch;
    const out: string[] = [];
    console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any);
    await program.parseAsync(["node", "cast", "decide", "show", "sd-1"]);
    expect(out).toContain(line);
  });
});

describe("cast decide ls --answered-since", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  it("takes epoch ms, a span back from now, or an ISO time", () => {
    expect(parseAnsweredSince("1792800000000", now)).toBe(1792800000000);
    expect(parseAnsweredSince("30m", now)).toBe(now - 30 * 60_000);
    expect(parseAnsweredSince("24h", now)).toBe(now - 86_400_000);
    expect(parseAnsweredSince("7d", now)).toBe(now - 7 * 86_400_000);
    expect(parseAnsweredSince("2026-10-23T00:00:00Z", now)).toBe(Date.parse("2026-10-23T00:00:00Z"));
    expect(parseAnsweredSince("soon", now)).toBeNull();
  });

  it("prints the card, its answer and the task it rules on", () => {
    const out = formatAnsweredList([
      { id: "x", short_id: "sd-9", question: "Raise the fee?", options: ["Yes", "No"], answer_label: "Yes", answer_text: "before the intro", answered_by: { kind: "user", name: "Cam" }, resolved_at: now, task: { short_id: "ct-1", title: "Fee", status: "done", project: "People & Deals" } },
    ]);
    expect(out).toContain("sd-9  Raise the fee?");
    expect(out).toContain("→ Yes: before the intro (Cam)");
    expect(out).toContain("ct-1  Fee  [People & Deals]");
    expect(formatAnsweredList([])).toBe("No cards answered in that window.");
  });
});

// A person hands a decision on (convex decisionHandoff.ts): pass --to a
// teammate with a note, escalate to the owner's manager with a required note.
// Both work from a plain shell, with no session.
describe("cast decide pass --to and escalate on the wire", () => {
  const SITE = "https://x.test";
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const realError = console.error;
  const realExit = process.exit;
  let logs: string[] = [];
  const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => null } as any;

  beforeEach(() => {
    calls.length = 0;
    logs = [];
    globalThis.fetch = (async (url: string | URL | Request, init: RequestInit) => {
      const path = String(url).slice(SITE.length);
      const { api_token: _token, ...body } = JSON.parse(String(init.body));
      calls.push({ path, body });
      const reply = path === "/cli/decide/pass-to" ? { passed: true, short_id: "sd-7", to: { _id: "u2", name: "Sam" } } : { escalated: true, short_id: "sd-7", to: ["Morgan"] };
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as typeof fetch;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    console.error = realError;
    process.exit = realExit;
  });

  async function run(...argv: string[]) {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", ...argv]);
  }

  it("pass --to posts the person and the note, and names who has it", async () => {
    await run("pass", "sd-7", "--to", "sam", "--note", "You know the parser");
    expect(calls).toEqual([{ path: "/cli/decide/pass-to", body: { decision_id: "sd-7", to: "sam", note: "You know the parser" } }]);
    expect(logs.join("\n")).toContain("sd-7 to Sam, with your note");
  });

  it("escalate posts the note and names whom it went to", async () => {
    await run("escalate", "sd-7", "--note", "Costs money");
    expect(calls).toEqual([{ path: "/cli/decide/escalate", body: { decision_id: "sd-7", note: "Costs money" } }]);
    expect(logs.join("\n")).toContain("Escalated: sd-7 to Morgan");
  });

  it("escalate without a note is refused before any request", async () => {
    await expect(run("escalate", "sd-7")).rejects.toThrow("exit 1");
    expect(calls).toEqual([]);
    expect(logs.join("\n")).toContain("needs --note");
  });

  it("pass with no --to stays the role's pass up, which needs a session", async () => {
    await expect(run("pass", "sd-7", "--note", "up")).rejects.toThrow("exit 1");
    expect(calls).toEqual([]);
  });
});

// A category word outside the vocabulary is refused before any request (decisions-as-documents.md D1): the server
// would hold it for a person, but the asker meant something it never says.
describe("cast decide --category outside the vocabulary", () => {
  const SITE = "https://x.test";
  const calls: string[] = [];
  const bodies: any[] = [];
  const realFetch = globalThis.fetch;
  const realError = console.error;
  const realExit = process.exit;
  let errors: string[] = [];
  const deps = { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any;

  beforeEach(() => {
    calls.length = 0;
    errors = [];
    bodies.length = 0;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(String(url).slice(SITE.length));
      if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
    }) as typeof fetch;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
    process.exit = realExit;
  });

  async function run(...argv: string[]) {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, deps);
    await program.parseAsync(["node", "cast", "decide", ...argv]);
  }

  it("an ask with --category deploy is refused, naming the categories", async () => {
    await expect(run("Ship the fix?", "-o", "Ship", "-o", "Hold", "--context", "The fix is ready.", "--category", "deploy")).rejects.toThrow("exit 1");
    expect(calls).toEqual([]);
    expect(errors.join("\n")).toContain("--category deploy is not a category");
    expect(errors.join("\n")).toContain("production, billing, data, access, external, product, limit");
  });

  it("an edit with --category deploy is refused", async () => {
    await expect(run("edit", "sd-7", "--category", "deploy")).rejects.toThrow("exit 1");
    expect(calls.filter((c) => c === "/cli/decide")).toEqual([]);
    expect(errors.join("\n")).toContain("--category deploy is not a category");
  });

  it("an edit with --to is refused before any request instead of dropping the recipient", async () => {
    await expect(run("edit", "sd-7", "--to", "@ashot", "--question", "Ship it?")).rejects.toThrow("exit 1");
    expect(calls).toEqual([]);
    expect(errors.join("\n")).toContain("cast decide edit cannot change who answers");
    expect(errors.join("\n")).toContain("cast decide pass <sd-N> --to <person>");
  });

  it("an edit with --proposal is refused too", async () => {
    await expect(run("edit", "sd-7", "--proposal", "xp-3", "--question", "Apply?")).rejects.toThrow("exit 1");
    expect(errors.join("\n")).toContain("cannot change --proposal");
    expect(calls).toEqual([]);
  });

  it("an edit with --line reshapes the card into a one-line answer in place", async () => {
    await run("edit", "sd-7", "--line", "Your email");
    const edit = bodies.find((b) => b.action === "edit");
    expect(edit).toMatchObject({ decision_id: "sd-7", kind: "form", form: { fields: [{ key: "answer", label: "Your email", type: "text" }] } });
  });
});

// Which asks say `check`: the promise that this cast starts the card's readers, so the server holds it for them.
describe("cast decide asks for readers", () => {
  const SITE = "https://x.test";
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  let asks: any[] = [];
  let spec: string;
  beforeEach(() => {
    asks = [];
    spec = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cast-decide-form-")), "spec.json");
    fs.writeFileSync(spec, JSON.stringify({ question: "How should late orders be refunded?", kind: "form", form: { fields: [
      { key: "scope", label: "Which orders?", type: "select", options: ["All", "Only the first"] },
      { key: "when", label: "From when?", type: "select", options: ["Now", "Next month"] },
    ] } }));
    console.log = () => {};
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      asks.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ id: "d1", short_id: "sd-1" }), { status: 200 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    console.log = realLog;
    fs.rmSync(path.dirname(spec), { recursive: true, force: true });
  });
  async function posted(...argv: string[]) {
    const { Command } = await import("commander");
    const { registerDecideCommand } = await import("./decideCommand.js");
    const program = new Command();
    program.exitOverride();
    registerDecideCommand(program, { getCliEndpoint: () => ({ siteUrl: SITE, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any);
    program.command("vault"); // --run takes only a command cast has
    await program.parseAsync(["node", "cast", "decide", ...argv, "--context", "One real case.", "--no-task"]);
    return asks.at(-1);
  }

  it("a form of two menus with a page does, like any card with a page", async () => {
    expect(await posted("--spec", spec, "--report", "PageSlug01")).toMatchObject({ kind: "form", report_slug: "PageSlug01", check: true });
    expect(await posted("Refund?", "-o", "Yes", "-o", "No", "--report", "PageSlug01")).toMatchObject({ kind: "single", check: true });
    expect(await posted("Where do bills go?", "--line", "Billing email", "--report", "PageSlug01")).toMatchObject({ kind: "form", check: true });
  });

  it("an edit always does, and lets the server say whether the card needs them", async () => {
    await posted("edit", "sd-1", "--report", "PageSlug01");
    expect(asks.at(-1)).toMatchObject({ action: "edit", report_slug: "PageSlug01", check: true });
  });

  it("a value ask or a form with no page, and a --run, do not", async () => {
    expect((await posted("Where do bills go?", "--line", "Billing email")).check).toBeUndefined();
    expect((await posted("--spec", spec)).check).toBeUndefined();
    expect((await posted("Let this session read the key?", "--run", "cast vault ls", "--report", "PageSlug01")).check).toBeUndefined();
  });
});

describe("the cards' confidence against their answers", () => {
  const row = (answer_label: string, verdict: "ship" | "revise" | "drop", confidence?: number) => ({
    id: answer_label, question: "q", options: [], answer_label,
    recommended: { verdict, ...(confidence !== undefined ? { confidence } : {}) },
    task: { short_id: "ct-1", title: "t", status: "open" },
  });

  it("an answer that opens with neither Ship nor Drop is the Revise route", () => {
    expect(answeredVerdict(row("Ship it: raisers stay their own list", "ship"))).toBe("ship");
    expect(answeredVerdict(row("Drop it: keep one list", "drop"))).toBe("drop");
    expect(answeredVerdict(row("Also show the investor list before shipping", "ship"))).toBe("revise");
  });

  it("groups answered cards by confidence, each band with how often people answered as recommended", () => {
    const out = formatCalibration([
      row("Ship it", "ship", 92), row("Ship it", "ship", 95), row("Revise: book it", "ship", 90),
      row("Revise: queue it", "revise", 60), row("Drop it", "revise", 55),
      row("Ship it", "ship"),
    ]);
    expect(out).toBe([
      "confidence  cards  answered as recommended",
      "50-69%          2  1 (50%)",
      "90-99%          3  2 (67%)",
      "all             5  3 (60%), against 78% said on average",
      "1 more recommended without a confidence.",
    ].join("\n"));
  });

  it("says so while no answered card carries a confidence", () => {
    expect(formatCalibration([row("Ship it", "ship")])).toBe("No answered card carries a confidence yet (1 recommended without one).");
    expect(formatCalibration([])).toBe("No answered card carries a confidence yet.");
  });
});

describe("cast decide question read-back", () => {
  const capture = (fn: () => void): string => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try { fn(); } finally { console.log = log; }
    return lines.join("\n");
  };

  it("reads back a question that was set", () => {
    expect(capture(() => printPreview("Do we retry a declined card?", [], undefined, undefined, undefined, undefined))).toContain('alone, among dozens: "Do we retry a declined card?"');
  });

  it("stays quiet on an edit that leaves the question alone", () => {
    expect(capture(() => printPreview(undefined, [], undefined, "x".repeat(300), undefined, "kept"))).not.toContain("among dozens");
  });
});

// A card's page goes through the same picture copy as `cast publish`
// (publishPictures.ts), so whatever closes the page closes its pictures.
describe("cast decide --report with a stored picture", () => {
  it("publishes the page with the picture as a file of its own", async () => {
    const site = "https://x.test";
    const picture = `${site}/api/storage/0b1f7c52-9d1e-4a57-8f0a-2f7f3a1c9e44`;
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-decide-picture-"));
    const page = path.join(dir, "page.html");
    fs.writeFileSync(page, `<title>T</title><img src="${picture}">`);
    const published: any[] = [];
    const realFetch = globalThis.fetch;
    const realLog = console.log;
    console.log = () => {};
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) === picture) return new Response(png);
      if (String(url).endsWith("/cli/artifacts/publish")) published.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ slug: "abc123", url: `${site}/a/abc123` }), { status: 200 });
    }) as typeof fetch;
    try {
      const { Command } = await import("commander");
      const { registerDecideCommand } = await import("./decideCommand.js");
      const program = new Command();
      program.exitOverride();
      registerDecideCommand(program, { getCliEndpoint: () => ({ siteUrl: site, apiToken: "t" }), detectCurrentSessionId: () => "s1" } as any);
      await program.parseAsync(["node", "cast", "decide", "edit", "sd-1", "--report", page]);
    } finally {
      globalThis.fetch = realFetch;
      console.log = realLog;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(published).toHaveLength(1);
    expect(published[0].files).toMatchObject([{ from: [picture], content_b64: png.toString("base64") }]);
    expect(published[0].files[0].path).toMatch(/^_pic\/[0-9a-f]{32}\.png$/);
  });
});
