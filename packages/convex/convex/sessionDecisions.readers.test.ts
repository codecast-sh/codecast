// The independent read of a card (lib/cardReaders READER_ANGLES): a card asked with readers waits in `checking`,
// reaches nobody until both of its current version's readers pass it, and is read again whenever its words change.
import { describe, expect, test } from "bun:test";
import { answerCore, ask, askCore, edit, guardClientResolution, listForSessionCore } from "./sessionDecisions";
import { pagelessCardRefusal, readCheckApplies, rereadOnEdit } from "./lib/cardReaders";
import { readVerdictCore, registerReadersCore } from "./decisionReaders";
import { createStackCore } from "./decisionStacks";
import { pendingQueueDecisions } from "./lib/decisionInbox";
import { standingCard } from "./lib/gateChoices";
import { gateProblems } from "./lib/workflowGraphValidators";
import { HOST, seed, twoOptions } from "./testDecisions";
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

async function world(check = true, page: string | null = "PageSlug01") {
  const out = seed({ api_tokens: [{ _id: "api_tokens_1", user_id: HOST, token_hash: await hashToken(TOKEN) }] });
  for (const c of readerConvs) out.tables.conversations.push({ ...c });
  const asked = await askCore(out.ctx, { userId: HOST }, {
    session_id: "sess-plain",
    question: "Should a customer whose card is declined get one retry before we ask for another card?",
    options: twoOptions,
    context_md: "One real case.",
    report_slug: page ?? undefined,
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
  test("waits in checking, in nobody's queue, and the CLI row carries its page and read", async () => {
    const { ctx, tables, asked, row } = await world();
    expect(asked.checking).toBe(true);
    expect(row()).toMatchObject({ status: "checking", check_version: 1 });
    expect(inboxOf(tables, asked.id)).toHaveLength(0);
    expect(await pendingQueueDecisions(ctx, HOST)).toHaveLength(0);
    const listed = await listForSessionCore(ctx, { userId: HOST }, { session_id: "sess-plain" });
    const shaped = listed.decisions.find((d: any) => d.id === asked.id);
    expect(shaped.report_slug).toBe("PageSlug01");
    expect(shaped.report_url).toMatch(/\/a\/PageSlug01$/);
    expect(shaped.read).toMatchObject({ version: 1, passed: 0, of: 2 });
  });

  test("a card with no page, a --run or a trial's card is not held; its kind never matters", () => {
    expect(readCheckApplies({ check: true, report_slug: "x" })).toBe(true);
    expect(readCheckApplies({ check: true })).toBe(false);
    expect(readCheckApplies({ check: true, report_slug: "x", run: true })).toBe(false);
    expect(readCheckApplies({ check: true, report_slug: "x", trial: true })).toBe(false);
    expect(readCheckApplies({ report_slug: "x" })).toBe(false);
  });

  test("without check it goes straight to its people, as before", async () => {
    const { tables, asked, row } = await world(false);
    expect(row().status).toBe("pending");
    expect(asked.checking).toBeUndefined();
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
  });
});

describe("a form", () => {
  const menus = { fields: [
    { key: "scope", label: "Which orders get the refund?", type: "select" as const, options: ["All late orders", "Only the first"] },
    { key: "when", label: "When does it start?", type: "select" as const, options: ["Now", "Next month"] },
  ] };
  const line = { fields: [{ key: "answer", label: "Billing email", type: "text" as const }] };
  const QUESTION = "How should late orders be refunded?";
  /** The ask as the CLI's route makes it. */
  const post = (ctx: any, args: Record<string, unknown> = {}) =>
    (ask as any)._handler(ctx, { api_token: TOKEN, session_id: "sess-plain", question: QUESTION, options: [], kind: "form", form: menus, context_md: "One real case.", report_slug: "PageSlug01", check: true, ...args });
  async function formWorld(args: Record<string, unknown> = {}) {
    const w = await world();
    w.tables.session_decisions.splice(0);
    const asked = await post(w.ctx, args);
    return { ...w, asked, row: () => w.tables.session_decisions.find((d: any) => d._id === asked.id) };
  }
  const pass = async (ctx: any, id: string, version = 1, suffix = "") => {
    await seat(ctx, id, version, `sess-cold${suffix}`, `sess-record${suffix}`);
    await read(ctx, id, `sess-cold${suffix}`, "pass");
    return read(ctx, id, `sess-record${suffix}`, "pass");
  };
  const editAs = (ctx: any, args: Record<string, unknown>) => (edit as any)._handler(ctx, { api_token: TOKEN, session_id: "sess-plain", ...args });

  test("two menus and a page wait for both readers, and reach the person once both pass", async () => {
    const { ctx, tables, asked, row } = await formWorld();
    expect(asked.checking).toBe(true);
    expect(row()).toMatchObject({ status: "checking", check_version: 1, kind: "form" });
    expect(inboxOf(tables, asked.id)).toHaveLength(0);
    expect(await pendingQueueDecisions(ctx, HOST)).toHaveLength(0);
    expect((await pass(ctx, asked.id)).passed).toBe(true);
    expect(row().status).toBe("pending");
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
  });

  test("one line of text is held with a page, and goes straight through without one", async () => {
    expect((await formWorld({ form: line })).row().status).toBe("checking");
    const { tables, asked, row } = await formWorld({ form: line, report_slug: undefined });
    expect(row().status).toBe("pending");
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
  });

  test("from a cast that never says it starts readers it goes straight through, so nothing is held with nobody reading it", async () => {
    const { asked, row } = await formWorld({ check: undefined });
    expect(asked.checking).toBeUndefined();
    expect(row().status).toBe("pending");
    expect(row().check_version).toBeUndefined();
  });

  test("an edit to its fields is a new version, and leaves the person's queue until it passes", async () => {
    const { ctx, asked, row } = await formWorld();
    await pass(ctx, asked.id);
    expect(await editAs(ctx, { decision_id: asked.id, form: menus })).toMatchObject({ status: "pending" });
    const fields = [menus.fields[0], { ...menus.fields[1], options: ["Now", "Next year"] }];
    const r = await editAs(ctx, { decision_id: asked.id, form: { fields } });
    expect(r).toMatchObject({ status: "checking", reread: true, check_version: 2 });
    expect(await pendingQueueDecisions(ctx, HOST)).toHaveLength(0);
    expect((await pass(ctx, asked.id, 2, "2")).passed).toBe(true);
    expect(row().status).toBe("pending");
  });

  // An older cast sends no `check` for a form; it still starts readers when the reply says the card is held.
  test.each([true, undefined])("asked again after it passed (check %p), it is read again", async (check) => {
    const { ctx, asked, row } = await formWorld();
    await pass(ctx, asked.id);
    const again = await post(ctx, { check, context_md: "Another case." });
    expect(again).toMatchObject({ id: asked.id, updated: true, checking: true, check_version: 2 });
    expect(row()).toMatchObject({ status: "checking", readers: [], checks: [] });
  });

  test("a passed card turned into a form keeps its readers, by an edit and by asking again", async () => {
    const choice = { kind: "single", form: undefined, options: twoOptions };
    const edited = await formWorld(choice);
    await pass(edited.ctx, edited.asked.id);
    expect(await editAs(edited.ctx, { decision_id: edited.asked.id, kind: "form", form: menus })).toMatchObject({ status: "checking", reread: true, check_version: 2 });
    const again = await formWorld(choice);
    await pass(again.ctx, again.asked.id);
    expect(await post(again.ctx)).toMatchObject({ id: again.asked.id, checking: true, check_version: 2 });
    expect(again.row().kind).toBe("form");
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

  test.each(["category", "stack"])("%s alone keeps the same readers and leaves a passed card in its people's queue", async (field) => {
    const { ctx, asked, row } = await world();
    await seat(ctx, asked.id);
    const people = row().asked_user_ids;
    const readers = row().readers;
    const change = async (category: string) => {
      const stack = field === "stack" ? await createStackCore(ctx, HOST, { title: category, session_id: "sess-plain" }) : null;
      await editAs(ctx, { decision_id: asked.id, ...(stack ? { stack: stack.short_id } : { category }) });
      expect(row()).toMatchObject(stack ? { stack_id: stack.id } : { category });
    };
    await change("production");
    expect(row()).toMatchObject({ status: "checking", check_version: 1, readers, asked_user_ids: people });
    await read(ctx, asked.id, "sess-cold", "pass");
    await read(ctx, asked.id, "sess-record", "pass");
    await change("billing");
    expect(row()).toMatchObject({ status: "pending", check_version: 1, asked_user_ids: people });
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
  });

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

  test("a card already with its people leaves their queue until it passes again, and is not announced twice", async () => {
    const { ctx, tables, asked, row } = await world();
    await seat(ctx, asked.id);
    await read(ctx, asked.id, "sess-cold", "pass");
    await read(ctx, asked.id, "sess-record", "pass");
    expect(row().status).toBe("pending");
    await editAs(ctx, { decision_id: asked.id, question: "Should a declined card get one retry, or go straight to asking for another?" });
    expect(row().status).toBe("checking");
    expect(row().held_delivery).toMatchObject({ announce: false });
    expect(await pendingQueueDecisions(ctx, HOST)).toHaveLength(0);
    await seat(ctx, asked.id, 2, "sess-cold2", "sess-record2");
    await read(ctx, asked.id, "sess-cold2", "pass");
    await read(ctx, asked.id, "sess-record2", "pass");
    expect(row().status).toBe("pending");
    expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
    expect(inboxOf(tables, asked.id).length).toBeGreaterThan(0);
  });

  const pageless = async () => {
    const w = await world(true, null);
    expect(w.row()).toMatchObject({ status: "pending" });
    expect(w.row().check_version).toBeUndefined();
    return w;
  };

  test("a page given to a card already with its people starts its first read, whatever its kind", async () => {
    const form = { fields: [{ key: "answer", label: "Billing email", type: "text" }] };
    for (const shape of [{}, { kind: "multi" }, { kind: "rank" }, { kind: "form", form }]) {
      const { ctx, tables, asked, row } = await pageless();
      if ("kind" in shape) await editAs(ctx, { decision_id: asked.id, check: true, ...shape });
      expect(row().status).toBe("pending");
      const r = await editAs(ctx, { decision_id: asked.id, check: true, report_slug: "PageSlug01" });
      expect(r).toMatchObject({ status: "checking", checking: true, reread: true, check_version: 1 });
      expect(await pendingQueueDecisions(ctx, HOST)).toHaveLength(0);
      await seat(ctx, asked.id);
      await read(ctx, asked.id, "sess-cold", "pass");
      await read(ctx, asked.id, "sess-record", "pass");
      expect(row().status).toBe("pending");
      expect((await pendingQueueDecisions(ctx, HOST)).map((d: any) => d._id)).toContain(asked.id);
      expect(inboxOf(tables, asked.id)).toHaveLength(1);
    }
  });

  test("a page given by a cast that never says it starts readers leaves the card with its people", async () => {
    const { ctx, asked, row } = await pageless();
    expect(await editAs(ctx, { decision_id: asked.id, report_slug: "PageSlug01" })).toMatchObject({ status: "pending" });
    expect(row().status).toBe("pending");
  });

  test("an edit to a card with no page, or a trial's, starts no read", async () => {
    const { ctx, asked, row } = await pageless();
    expect(await editAs(ctx, { decision_id: asked.id, check: true, context_md: "Another case." })).toMatchObject({ status: "pending" });
    expect(rereadOnEdit({ ...row(), trial: true }, { check: true, report_slug: "PageSlug01" }).reread).toBe(false);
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

  // The runner names its presenting station by full conversation id, while the run's row keeps the short id it reported,
  // and a short id grows on collision: the older session keeps jx7agpk, the newer gets jx7agpkx. The asker's visit is
  // found by its node, so an answer from before the presenter's latest visit is never the gate's (ct-86756).
  test("standingCard finds the asker's visit by its node, never by a shared short-id prefix", async () => {
    const { ctx, row } = await world(false);
    const run = { _id: "workflow_runs_1", node_statuses: [
      { node_id: "build", session_id: "jx7agpk", started_at: 100 },
      { node_id: "present", session_id: "jx7agpkx", started_at: 500 },
    ] };
    const asker = { node: "present", session: "jx7agpkxvwtdhhk9p9hn0az2fx98m1zyt" };
    Object.assign(row(), { status: "answered", answer_index: 0, resolved_at: 300 });
    expect(await standingCard(ctx, run, "conversations_plain", "decide", asker)).toBeNull();
    Object.assign(row(), { resolved_at: 600 });
    expect((await standingCard(ctx, run, "conversations_plain", "decide", asker))?._id).toBe(row()._id);
    // With no station named, only the exact session id finds the visit: jx7agpkx is not jx7agpk's.
    Object.assign(row(), { resolved_at: 300 });
    expect(await standingCard(ctx, run, "conversations_plain", "decide", { session: "jx7agpkx" })).toBeNull();
    expect((await standingCard(ctx, run, "conversations_plain", "decide", { session: "jx7agpk" }))?._id).toBe(row()._id);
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

async function checkingGateCard() {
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
    return { ctx, tables, asked, run, card };
}

describe("a run's gate on a card with its readers", () => {
  test("the gate adopts the checking card and the run stays paused until it passes; then the card is with its people", async () => {
    const { ctx, tables, asked, run, card } = await checkingGateCard();
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gc", verdict: "pass", findings: "" });
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gr", verdict: "pass", findings: "" });
    expect(card().status).toBe("pending");
    expect(run.status).toBe("paused");
    expect(tables.decision_inbox.some((i: any) => i.decision_id === asked.id)).toBe(true);
  });

  // sd-7182: the record reader stood down on every version, so the card never left its readers and its person could
  // not answer it from anywhere. Readers advise; the people a card asks answer it whatever the readers said.
  test("a reader's stand-down never locks the card's person out: their answer is theirs and the run takes it", async () => {
    const { ctx, asked, run, card } = await checkingGateCard();
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gc", verdict: "pass", findings: "" });
    await readVerdictCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-gr", verdict: "stand_down", findings: "Already decided." });
    expect(card().status).toBe("checking");
    // A teammate the card does not ask still waits for the readers.
    const mate = await answerCore(ctx, { userId: gateKit.MATE }, { decision_id: asked.id, answer_index: 0 });
    expect(mate.error).toBeDefined();
    // A session on its own judgment never answers as a person.
    const own = await answerCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-spawner", answer_index: 0 });
    expect(own.error).toContain("cannot answer as a person");
    expect(card().status).toBe("checking");
    const done = await answerCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, answer_index: 0 });
    expect(done.error).toBeUndefined();
    expect(done.already_resolved).toBe(false);
    expect(card()).toMatchObject({ status: "answered", answer_index: 0, resolved_by: gateKit.HOST, answered_by: { kind: "user", id: String(gateKit.HOST) } });
    expect(card().answered_by.via).toBeUndefined();
    expect(run.status).toBe("running");
    expect(run.gate_response).toBeDefined();
  });

  test("the person's own word through --for-human answers it too, recorded through that session", async () => {
    const { ctx, asked, card } = await checkingGateCard();
    const done = await answerCore(ctx, { userId: gateKit.HOST }, { decision_id: asked.id, session_id: "sess-spawner", for_human: true, answer_index: 0 });
    expect(done.error).toBeUndefined();
    expect(card()).toMatchObject({ status: "answered", answered_by: { kind: "user", id: String(gateKit.HOST), via: "conversations_spawner" } });
  });

  test("the web rail keeps a checking card's answer for its people and drops anyone else's", () => {
    const row = { status: "checking", asked_user_ids: ["users_p"], user_id: "users_asker" };
    const patch = { status: "answered", answer_index: 0, resolved_at: 1 };
    expect(guardClientResolution(row, patch, "users_p")).toEqual(patch);
    expect(guardClientResolution(row, patch, "users_other")).toEqual({});
    expect(guardClientResolution(row, patch)).toEqual({});
  });

  // sd-7182: "Land it" and "Send it back" named no edge, so the first alignment kept only Drop and the run's mirror lost
  // Ship. A presenter routing the options realigns them against every edge the gate offers in the run's pinned graph.
  test("routing a card's options realigns them against the gate's edges in the pinned graph, not the mirror left before", async () => {
    const edges = [
      { from: "decide", to: "ship", label: "[S] Ship :: Merges it" },
      { from: "decide", to: "revise", label: "[R] Revise :: Your note goes back" },
      { from: "decide", to: "dropped", label: "[D] Drop :: Closes it" },
    ];
    const { ctx, tables } = await gateKit.seed({ workflow_versions: [{ _id: "workflow_versions_v1", workflow_id: "workflows_line", snapshot: { edges, nodes: [] } }] });
    tables.workflow_runs[0].graph_version_id = "workflow_versions_v1";
    tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", short_id: "conver1", parent_conversation_id: "conversations_primary", user_id: gateKit.HOST, team_id: gateKit.TEAM, message_count: 4 });
    const words = [{ label: "Land it" }, { label: "Send it back" }, { label: "Drop it" }];
    const asked = await askCore(ctx, { userId: gateKit.HOST }, { session_id: "sess-card", question: "Land it?", options: words, blocking: true });
    const choices = edges.map((e) => ({ key: e.label.slice(1, 2), label: e.label.split(" :: ")[0], target: e.to }));
    await pauseAtGateCore(ctx, { userId: gateKit.HOST }, { run_id: gateKit.RUN as any, node_id: "decide", prompt: "Land it?", choices, asker: "card_write", asker_session_id: "conver1" });
    const run = tables.workflow_runs[0];
    expect(run.gate_choices.map((c: any) => c.key)).toEqual(["", "", "D"]);
    const routed = await (edit as any)._handler(ctx, { api_token: gateKit.TOKEN, session_id: "sess-card", decision_id: asked.id, options: [{ label: "Land it", route: "ship" }, { label: "Send it back", route: "revise" }, { label: "Drop it", route: "drop" }] });
    expect(routed.error).toBeUndefined();
    expect(run.gate_choices.map((c: any) => [c.key, c.target])).toEqual([["S", "ship"], ["R", "revise"], ["D", "dropped"]]);
  });
});
