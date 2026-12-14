// The independent read of a card (lib/cardReaders READER_ANGLES): a card asked with readers waits in `checking`,
// reaches nobody until both of its current version's readers pass it, and is read again whenever its words change.
import { describe, expect, test } from "bun:test";
import { answerCore, askCore, edit, guardClientResolution, listForSessionCore, openToAnswer } from "./sessionDecisions";
import { pagelessCardRefusal, readCheckApplies } from "./lib/cardReaders";
import { readVerdictCore, registerReadersCore } from "./decisionReaders";
import { pendingQueueDecisions } from "./lib/decisionInbox";
import { standingCard } from "./lib/gateChoices";
import { gateProblems } from "./lib/workflowGraphValidators";
import { BOSS, HOST, seed, twoOptions } from "./testDecisions";
import { hashToken } from "./apiTokens";
import { pauseAtGateCore } from "./workflow_runs";
import * as gateKit from "./workflow_runs.gate.testkit";

const TOKEN = "readers-token";
const readerConvs = [
  { _id: "conversations_cold", session_id: "sess-cold", short_id: "jxcold1", user_id: HOST, message_count: 1, parent_conversation_id: "conversations_plain" },
  { _id: "conversations_record", session_id: "sess-record", short_id: "jxrec01", user_id: HOST, message_count: 1, parent_conversation_id: "conversations_plain" },
  // A session the asker did not start: never one of its card's readers.
  { _id: "conversations_stranger", session_id: "sess-stranger", user_id: HOST, message_count: 1 },
  // Readers for a second version.
  { _id: "conversations_cold2", session_id: "sess-cold2", user_id: HOST, message_count: 1, parent_conversation_id: "conversations_plain" },
  { _id: "conversations_record2", session_id: "sess-record2", user_id: HOST, message_count: 1, parent_conversation_id: "conversations_plain" },
];

async function world(check = true, report_slug: string | undefined = "PageSlug01") {
  const out = seed({ api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }] });
  for (const c of readerConvs) out.tables.conversations.push({ ...c });
  const asked = await askCore(out.ctx, { userId: HOST }, {
    session_id: "sess-plain",
    question: "Should a customer whose card is declined get one retry before we ask for another card?",
    options: twoOptions,
    context_md: "One real case.",
    report_slug,
    check,
  });
  return { ...out, asked, row: () => out.tables.session_decisions.find((d: any) => d._id === asked.id) };
}
const seat = (ctx: any, id: string, version = 1, cold = "sess-cold", record = "sess-record") =>
  registerReadersCore(ctx, { userId: HOST }, { decision_id: id, session_id: "sess-plain", version, readers: [{ angle: "cold", session: cold }, { angle: "record", session: record }] });
const read = (ctx: any, id: string, session: string, verdict: string, findings = "", version?: number) =>
  readVerdictCore(ctx, { userId: HOST }, { decision_id: id, session_id: session, verdict, findings, ...(version !== undefined ? { version } : {}) });
const inboxOf = (tables: any, id: string) => tables.decision_inbox.filter((i: any) => i.decision_id === id);
const toldAsker = (tables: any) => tables.pending_messages.filter((m: any) => m.conversation_id === "conversations_plain").map((m: any) => String(m.content));

describe("a card asked with readers", () => {
  test("waits in checking, told to nobody yet but found by its people, and the CLI row carries its page and read", async () => {
    const { ctx, tables, asked, row } = await world();
    expect(asked.checking).toBe(true);
    expect(row()).toMatchObject({ status: "checking", check_version: 1 });
    expect(inboxOf(tables, asked.id)).toHaveLength(0);
    expect(tables.notifications ?? []).toHaveLength(0);
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => [d._id, d.status])).toEqual([[asked.id, "checking"]]);
    expect(await pendingQueueDecisions(ctx, BOSS)).toHaveLength(0);
    const listed = await listForSessionCore(ctx, { userId: HOST }, { session_id: "sess-plain" });
    const shaped = listed.decisions.find((d: any) => d.id === asked.id);
    expect(shaped.report_slug).toBe("PageSlug01");
    expect(shaped.report_url).toMatch(/\/a\/PageSlug01$/);
    expect(shaped.read).toMatchObject({ version: 1, passed: 0, of: 2 });
  });

  test("a card with no page, a --run or a form value ask is not held", () => {
    expect(readCheckApplies({ check: true, report_slug: "x" })).toBe(true);
    expect(readCheckApplies({ check: true })).toBe(false);
    expect(readCheckApplies({ check: true, report_slug: "x", run: true })).toBe(false);
    expect(readCheckApplies({ check: true, report_slug: "x", kind: "form" })).toBe(false);
    expect(readCheckApplies({ report_slug: "x" })).toBe(false);
  });

  test("without check it goes straight to its people, as before", async () => {
    const { tables, asked, row } = await world(false);
    expect(row().status).toBe("pending");
    expect(asked.checking).toBeUndefined();
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
  });
});

describe("only the readers the asker started for this version record a verdict", () => {
  test("the asker itself and a session it did not start cannot be named", async () => {
    const { ctx, asked } = await world();
    const self = await registerReadersCore(ctx, { userId: HOST }, { decision_id: asked.id, session_id: "sess-plain", version: 1, readers: [{ angle: "cold", session: "sess-plain" }, { angle: "record", session: "sess-record" }] });
    expect(self.error).toContain("cannot read its own card");
    const stranger = await seat(ctx, asked.id, 1, "sess-stranger");
    expect(stranger.error).toContain("not a reader this session started");
    const wrongVersion = await seat(ctx, asked.id, 2);
    expect(wrongVersion.error).toContain("version 1");
  });

  test("a session that is not a reader is refused, and nothing changes", async () => {
    const { ctx, asked, row } = await world();
    await seat(ctx, asked.id);
    const r = await read(ctx, asked.id, "sess-stranger", "pass");
    expect(r.error).toContain("Only the readers");
    const asker = await read(ctx, asked.id, "sess-plain", "pass");
    expect(asker.error).toContain("Only the readers");
    expect(row().checks).toHaveLength(0);
    expect(row().status).toBe("checking");
  });

  test("one pass is not enough; two passes send it to its people and tell the asker", async () => {
    const { ctx, tables, asked, row } = await world();
    await seat(ctx, asked.id);
    const first = await read(ctx, asked.id, "sess-cold", "pass", "I would pick retry once.");
    expect(first).toMatchObject({ recorded: "cold", passed: false, complete: false });
    expect(row().status).toBe("checking");
    expect(inboxOf(tables, asked.id)).toHaveLength(0);
    const second = await read(ctx, asked.id, "sess-record", "pass");
    expect(second.passed).toBe(true);
    expect(row().status).toBe("pending");
    expect(row().held_delivery).toBeUndefined();
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
    expect(toldAsker(tables).some((m: string) => m.includes("passed both readers"))).toBe(true);
  });

  test("a revise holds the card and tells the asker once, with every finding", async () => {
    const { ctx, tables, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "revise", "1. The question names sd-12.");
    expect(toldAsker(tables)).toHaveLength(0);
    await read(ctx, asked.id, "sess-record", "pass");
    expect(row().status).toBe("checking");
    expect(inboxOf(tables, asked.id)).toHaveLength(0);
    const told = toldAsker(tables);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("did not pass its readers");
    expect(told[0]).toContain("1. The question names sd-12.");
    expect(told[0]).toContain("--reply -");
  });

  test("a stand down tells the asker to take it back and settle it itself", async () => {
    const { ctx, tables, asked } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "pass");
    await read(ctx, asked.id, "sess-record", "stand_down", "The retry rule is written in billing policy.");
    expect(toldAsker(tables)[0]).toContain(`cast decide cancel ${asked.short_id}`);
  });

  test("an unknown verdict is refused", async () => {
    const { ctx, asked } = await world();
    await seat(ctx, asked.id);
    expect((await read(ctx, asked.id, "sess-cold", "looks fine")).error).toContain("pass, revise, stand_down");
  });
});

describe("an edit is a new version, read again", () => {
  const editAs = (ctx: any, args: Record<string, unknown>) => (edit as any)._handler(ctx, { api_token: TOKEN, session_id: "sess-plain", ...args });

  test("it clears the verdicts, hands the last round and the reply on, and the old readers no longer count", async () => {
    const { ctx, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "revise", "1. No after shown.");
    await read(ctx, asked.id, "sess-record", "pass");
    const r = await editAs(ctx, { decision_id: asked.id, context_md: "One real case, with the after.", check_reply: "1. Added the replayed after." });
    expect(r).toMatchObject({ status: "checking", reread: true, check_version: 2 });
    expect(row()).toMatchObject({ status: "checking", check_version: 2, checks: [], readers: [], check_reply: "1. Added the replayed after." });
    expect(row().prior_checks).toEqual([
      { angle: "cold", verdict: "revise", findings: "1. No after shown.", version: 1 },
      { angle: "record", verdict: "pass", findings: "", version: 1 },
    ]);
    expect((await read(ctx, asked.id, "sess-cold", "pass")).error).toContain("Only the readers started for version 2");
    await seat(ctx, asked.id, 2, "sess-cold2", "sess-record2");
    expect((await read(ctx, asked.id, "sess-cold2", "pass", "", 1)).error).toContain("changed since you read it");
  });

  test("a card already with its people stays in their queue as checking until it passes again, and is not announced twice", async () => {
    const { ctx, tables, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "pass");
    await read(ctx, asked.id, "sess-record", "pass");
    expect(row().status).toBe("pending");
    await editAs(ctx, { decision_id: asked.id, question: "Should a declined card get one retry, or go straight to asking for another?" });
    expect(row().status).toBe("checking");
    expect(row().held_delivery).toMatchObject({ announce: false });
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => [d._id, d.status])).toEqual([[asked.id, "checking"]]);
    await seat(ctx, asked.id, 2, "sess-cold2", "sess-record2");
    await read(ctx, asked.id, "sess-cold2", "pass");
    await read(ctx, asked.id, "sess-record2", "pass");
    expect(row().status).toBe("pending");
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
  });

  test("an edit that changes nothing a person reads keeps the read", async () => {
    const { ctx, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "pass");
    const r = await editAs(ctx, { decision_id: asked.id, impact: 3 });
    expect(r.reread).toBe(false);
    expect(row().check_version).toBe(1);
    expect(row().checks).toHaveLength(1);
  });
});

describe("a gate holds on a card still with its readers", () => {
  test("standingCard takes a checking card as the gate's card", async () => {
    const { ctx, asked } = await world();
    const run = { _id: "workflow_runs_1", node_statuses: [] };
    const card = await standingCard(ctx, run, "conversations_plain", "decide", undefined);
    expect(card?._id).toBe(asked.id);
    expect(card?.status).toBe("checking");
  });
});

describe("the page-less refusal", () => {
  const blocking = { blocking: true, kind: "single" };
  test("is off, so every card still posts", () => {
    expect(pagelessCardRefusal(blocking)).toBeNull();
  });
  test("when on, refuses a blocking card with no page and steers to the kit", () => {
    expect(pagelessCardRefusal(blocking, true)).toContain("cast decide kit");
  });
  test("when on, lets through a page, a --run ask, a value ask, an advisory card and a run's failure gate", () => {
    expect(pagelessCardRefusal({ ...blocking, report_slug: "x" }, true)).toBeNull();
    expect(pagelessCardRefusal({ ...blocking, run: "cast vault grant x" }, true)).toBeNull();
    expect(pagelessCardRefusal({ blocking: true, kind: "form" }, true)).toBeNull();
    expect(pagelessCardRefusal({ blocking: false }, true)).toBeNull();
    expect(pagelessCardRefusal({ ...blocking, workflow_run_id: "workflow_runs_1" }, true)).toBeNull();
  });
});

describe("gates that name no presenter", () => {
  const nodes = [
    { id: "present", shape: "tab" },
    { id: "decide", shape: "hexagon", asker: "present" },
    { id: "old", shape: "hexagon", doc: "$review_body" },
  ];
  test("pass while gates still compose their own cards", () => {
    expect(gateProblems(nodes)).toEqual([]);
  });
  test("are refused once they stop: no asker, and a doc of its own", () => {
    const problems = gateProblems(nodes, true);
    expect(problems).toHaveLength(2);
    expect(problems.join(" ")).toContain("gate old names no asker=");
    expect(problems.join(" ")).toContain("gate old carries doc=");
  });
});

describe("a run's gate on a card with its readers", () => {
  test("the gate adopts the checking card and the run stays paused until it passes; then the card is with its people", async () => {
    const { ctx, tables } = await gateKit.seed();
    tables.conversations.push(
      { _id: "conversations_card", session_id: "sess-card", short_id: "conver1", parent_conversation_id: "conversations_primary", user_id: gateKit.HOST, team_id: gateKit.TEAM, message_count: 4 },
      { _id: "conversations_gc", session_id: "sess-gc", user_id: gateKit.HOST, message_count: 1, parent_conversation_id: "conversations_card" },
      { _id: "conversations_gr", session_id: "sess-gr", user_id: gateKit.HOST, message_count: 1, parent_conversation_id: "conversations_card" },
    );
    const asked = await askCore(ctx, { userId: gateKit.HOST }, { session_id: "sess-card", question: "Ship it?", options: [{ label: "Ship it" }, { label: "Drop it" }], blocking: true, report_slug: "PageSlug02", check: true });
    expect(asked.checking).toBe(true);
    const paused: any = await pauseAtGateCore(ctx, { userId: gateKit.HOST }, { run_id: gateKit.RUN as any, node_id: "decide", prompt: "Ship this change?", choices: gateKit.choices, asker: "card_write", asker_session_id: "conver1" });
    expect(paused.ok).toBe(true);
    const run = tables.workflow_runs[0];
    expect(run.status).toBe("paused");
    expect(run.gate_decision_id).toBe(asked.id);
    expect(run.gate_response).toBeUndefined();
    const card = () => tables.session_decisions.find((d: any) => d._id === asked.id);
    expect(card().status).toBe("checking");
    await registerReadersCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-card", version: 1, readers: [{ angle: "cold", session: "sess-gc" }, { angle: "record", session: "sess-gr" }] });
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gc", verdict: "pass", findings: "" });
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gr", verdict: "pass", findings: "" });
    expect(card().status).toBe("pending");
    expect(run.status).toBe("paused");
    expect(tables.decision_inbox.some((i: any) => i.decision_id === asked.id)).toBe(true);
  });
});

// ct-110968: the person a card asks need not wait on its readers to answer it.
describe("the people a card asks answer it while its readers check it", () => {
  const editAs = (ctx: any, args: Record<string, unknown>) => (edit as any)._handler(ctx, { api_token: TOKEN, session_id: "sess-plain", ...args });
  const answer = (ctx: any, userId: any, id: string) => answerCore(ctx, { userId }, { decision_id: id, answer_index: 1 });

  test("on its first version: answered, delivered to the asker, and refused to anyone it does not ask", async () => {
    const { ctx, tables, asked, row } = await world();
    expect(openToAnswer(row(), BOSS)).toBe(false);
    expect(guardClientResolution(row(), { status: "answered", answer_index: 0 }, BOSS)).toEqual({});
    expect(guardClientResolution(row(), { status: "answered", answer_index: 0 }, HOST)).toEqual({ status: "answered", answer_index: 0 });
    expect((await answer(ctx, BOSS, asked.id)).error).toBeDefined();
    expect(row().status).toBe("checking");
    expect((await answer(ctx, HOST, asked.id)).error).toBeUndefined();
    expect(row()).toMatchObject({ status: "answered", answer_index: 1 });
    expect(toldAsker(tables).some((m: string) => m.includes("Decision:"))).toBe(true);
  });

  test("on a version read again (3)", async () => {
    const { ctx, asked, row } = await world();
    await editAs(ctx, { decision_id: asked.id, context_md: "Version two." });
    await editAs(ctx, { decision_id: asked.id, context_md: "Version three." });
    expect(row()).toMatchObject({ status: "checking", check_version: 3 });
    expect((await answer(ctx, HOST, asked.id)).error).toBeUndefined();
    expect(row().status).toBe("answered");
  });

  test("a reader who reports after the answer records nothing, calmly, and the card is not delivered again", async () => {
    const { ctx, tables, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "pass");
    await answer(ctx, HOST, asked.id);
    const told = toldAsker(tables).length;
    const late = await read(ctx, asked.id, "sess-record", "pass");
    expect(late.error).toBeUndefined();
    expect(late).toMatchObject({ recorded: null, settled: "answered", passed: false });
    expect(row().status).toBe("answered");
    expect(row().checks).toHaveLength(1);
    expect(inboxOf(tables, asked.id).every((i: any) => i.status !== "pending")).toBe(true);
    expect(toldAsker(tables)).toHaveLength(told);
  });
});
