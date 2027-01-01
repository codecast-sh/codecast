import { scheduleNeedsInputCheck } from "./managedSessions";
import { allModules } from "./testModules.testkit";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import { agentSetupMarker } from "@codecast/shared/contracts";
import { buildPassRuns } from "../../web/lib/passRuns";
import { shownContent } from "../../web/components/conversation/classify";
import { classifyUserRows } from "../../web/lib/userRowKinds";
import schema from "./schema";
import { isNavigableUserMessage } from "./userMessagesFilter";
import { slowModel } from "./lib/modelClock.testkit";
import { captureFetch, goldenBody, recordGolden, loadGolden, type GoldenCase } from "./__golden__/golden.testkit";
import { placedNeedsInput, buildSettlePrompt, parseSettleReply, parseSettleVerdict, settleRequest, settleRequests, shapeFinalMessage, shapeSettleTail, unansweredAsk, SETTLE_WORDING, SETTLE_FINAL_HEAD_CHARS, SETTLE_FINAL_TAIL_CHARS, SETTLE_CONTEXT_CHARS, SETTLE_SCAN_ROWS, SETTLE_TAIL_MESSAGES } from "./idleSummary";

// The settle classifier's pure half. What the model is asked, and how its
// answer is read, must be stable: the settle eval (`./evals check settle`)
// grades the live model against the same builder.
describe("shapeSettleTail", () => {
  const rows = (turns: Array<[string, string]>) => turns.map(([role, content]) => ({ role, content })).reverse();

  test("marks the last assistant message as FINAL and keeps its END", () => {
    const long = "opening. " + "middle filler. ".repeat(600) + "So the standup question is: ship B alone or B+A?";
    const out = shapeSettleTail(rows([["user", "explain"], ["assistant", long]]));
    const fin = out.find((m) => m.isFinal)!;
    expect(fin.content.endsWith("ship B alone or B+A?")).toBe(true);
    expect(fin.content.startsWith("opening.")).toBe(true);
    expect(fin.content).toContain("chars omitted");
    expect(fin.content.length).toBeLessThanOrEqual(SETTLE_FINAL_HEAD_CHARS + SETTLE_FINAL_TAIL_CHARS + 60);
  });

  test("earlier messages are context-trimmed; a trailing user message does not steal FINAL", () => {
    const out = shapeSettleTail(rows([["assistant", "a".repeat(2000)], ["user", "<session-message>ok</session-message>"]]));
    expect(out[0].isFinal).toBe(true);
    expect(out[0].content.length).toBeLessThanOrEqual(SETTLE_FINAL_HEAD_CHARS + SETTLE_FINAL_TAIL_CHARS);
    expect(out[1].isFinal).toBe(false);
    // Only the final assistant message keeps its length; a non-final one is trimmed.
    const two = shapeSettleTail(rows([["assistant", "b".repeat(2000)], ["assistant", "final"]]));
    expect(two[0].content.length).toBe(SETTLE_CONTEXT_CHARS);
    expect(two[1].isFinal).toBe(true);
  });

  test("bulky blocks collapse to markers", () => {
    expect(shapeFinalMessage("Report:\n```cast-canvas\n<div>" + "x".repeat(5000) + "</div>\n```\nDone.")).toBe("Report:\n[canvas report]\nDone.");
  });

  test("a halted tool call after the final text adds the mid-work note — but not after a wrap-up or an external message", () => {
    const halted = shapeSettleTail([
      { role: "assistant", content: "", tool_calls: [{}] },
      { role: "user", content: "", tool_results: [{}] },
      { role: "assistant", content: "OTA is live. Now the native build:" },
    ]);
    expect(halted.some((m) => m.role === "note")).toBe(true);
    // Ended on a RESULT (cast state as the last action): settled on purpose.
    const wrapped = shapeSettleTail([
      { role: "user", content: "", tool_results: [{}] },
      { role: "assistant", content: "", tool_calls: [{}] },
      { role: "assistant", content: "Shipped it." },
    ]);
    expect(wrapped.some((m) => m.role === "note")).toBe(false);
    // A teammate shutdown arrived after the report; the halted call answered it.
    const shutdown = shapeSettleTail([
      { role: "assistant", content: "", tool_calls: [{}] },
      { role: "user", content: "<teammate-message>shutdown_request</teammate-message>" },
      { role: "assistant", content: "Report sent." },
    ]);
    expect(shutdown.some((m) => m.role === "note")).toBe(false);
  });

  test("tool-result carriers and low-signal prompts drop out", () => {
    const out = shapeSettleTail([
      { role: "user", content: "", tool_results: [{}] },
      { role: "assistant", content: "shipped it" },
    ]);
    expect(out.map((m) => m.content)).toEqual(["shipped it"]);
  });
});

describe("a passed turn", () => {
  const ask = { role: "assistant", content: "Which price, new customers or everyone?" };
  const wake = { role: "user", content: '<session-message from="jx7bm3n" intent="inform">\nCI is green.\n</session-message>' };
  const call = { role: "assistant", content: "", tool_calls: [{}] };
  const result = { role: "user", content: "", tool_results: [{}] };
  const pass = { role: "assistant", content: "[pass]" };

  test("leaves the session where its last real message left it", () => {
    const out = shapeSettleTail([pass, wake, pass, result, call, wake, ask, { role: "user", content: "Set the price" }]);
    expect(out.map((m) => [m.content, m.isFinal])).toEqual([["Set the price", false], [ask.content, true]]);
  });

  test("progress words of a passed turn are never the last word", () => {
    const say = { role: "assistant", content: "Checking." };
    expect(shapeSettleTail([pass, say, wake, ask]).map((m) => [m.content, m.isFinal])).toEqual([[ask.content, true]]);
    expect(shapeSettleTail([pass, say, result, call, wake, ask]).map((m) => m.content)).toEqual([ask.content]);
    // The window starts inside the turn: it still adds nothing.
    expect(shapeSettleTail([pass, say, result, call])).toEqual([]);
  });

  test("an answer the person was owed stays the last word", () => {
    const out = shapeSettleTail([pass, { role: "assistant", content: "It costs $40." }, wake, { role: "user", content: "What does it cost?" }]);
    expect(out.find((m) => m.isFinal)?.content).toBe("It costs $40.");
  });

  test("never drops a person's message, or a wake the agent answered", () => {
    expect(shapeSettleTail([pass, { role: "user", content: "Everyone" }, ask]).map((m) => m.content)).toEqual([ask.content, "Everyone"]);
    expect(shapeSettleTail([ask, wake])).toHaveLength(2);
  });
});

// One transcript through both readers: what the thread folds away is what the
// settle check skips, so neither hides a question the other still shows.
describe("the thread and the settle check agree on a passed turn", () => {
  const wake = { role: "user", content: '<session-message from="jx7bm3n" intent="inform">\nCI is green.\n</session-message>' };
  const person = { role: "user", content: "Set the price" };
  const say = (content: string) => ({ role: "assistant", content });
  const pass = say("[pass]");
  const ran = (command: string, output = "ok") => [
    { role: "assistant", content: "", tool_calls: [{ id: "t1", name: "Bash", input: JSON.stringify({ command }) }] },
    { role: "user", content: "", tool_results: [{ tool_use_id: "t1", content: output }] },
  ];
  const cases: Record<string, { rows: any[]; kept: string[]; tail?: string[]; final: string }> = {
    "progress words fold": { rows: [say("Done."), wake, ...ran("gh run list"), say("Checking."), pass], kept: ["Done."], final: "Done." },
    "a question on a card stays": { rows: [say("Done."), wake, say("Should I ship it?"), ...ran('cast decide "Ship it?" -o "Ship" -o "No"'), pass], kept: ["Done.", wake.content, "Should I ship it?"], final: "Should I ship it?" },
    "a setup card stays": { rows: [say("Done."), wake, say("The browser is not paired."), ...ran("cast browser snapshot -i", agentSetupMarker("browser")), pass], kept: ["Done.", wake.content, "The browser is not paired."], final: "The browser is not paired." },
    "words sent with cast say stay": { rows: [say("Done."), wake, say("Telling them."), ...ran('cast say "It is live"'), pass], kept: ["Done.", wake.content, "Telling them."], final: "Telling them." },
    "a picture stays": { rows: [say("Done."), wake, { ...say("Here it is."), images: [{ media_type: "image/png" }] }, pass], kept: ["Done.", wake.content, "Here it is."], final: "Here it is." },
    "an owed answer stays": { rows: [person, wake, say("It costs $40."), pass], kept: [person.content, wake.content, "It costs $40."], final: "It costs $40." },
    "thinking alone leaves the answer owed": { rows: [person, { ...say(""), thinking: "Hm" }, wake, say("It costs $40."), pass], kept: [person.content, wake.content, "It costs $40."], final: "It costs $40." },
  };
  cases["a question beside the token stays"] = { rows: [say("Done."), wake, say("Two seats are left."), { ...pass, tool_calls: [{ id: "t1", name: "AskUserQuestion", input: "{}" }] }], kept: ["Done.", wake.content, "Two seats are left."], final: "Two seats are left." };
  // No words of theirs to summarize, and still the person: what the agent says next is for them.
  const chart = { ...person, images: [{ media_type: "image/png" }] };
  for (const [name, theirs] of Object.entries({
    "a picture with no words": { ...chart, content: "" },
    "a picture sent as [image]": { ...chart, content: "[image]" },
    "an interruption": { ...person, content: "[Request interrupted by user]" },
  })) {
    const asked = "The chart is missing December. Should I add it?";
    cases[`an answer owed to ${name} stays`] = { rows: [say("All done."), theirs, wake, say(asked), pass], kept: ["All done.", ...(theirs.content ? [theirs.content] : []), wake.content, asked], tail: ["All done.", wake.content, asked], final: asked };
  }
  // It draws nothing in the thread, so it stands outside the run there.
  const reminder = { ...person, content: "<system-reminder>Mind the budget.</system-reminder>" };
  cases["a row of reminders opens no turn"] = { rows: [say("Done."), wake, reminder, say("Checking."), pass], kept: ["Done.", reminder.content], tail: ["Done."], final: "Done." };
  for (const [name, { rows, kept, tail: read = kept, final }] of Object.entries(cases)) {
    test(name, () => {
      const messages = rows.map((r, i) => ({ _id: `m${i}`, timestamp: 1000 + i, ...r }));
      const timeline = messages.map((data) => ({ type: "message" as const, data, timestamp: data.timestamp }));
      const kinds = classifyUserRows(timeline as any, messages as any, {});
      const { headOf } = buildPassRuns(timeline as any, (id) => kinds.get(id), messages as any);
      expect(messages.filter((m) => shownContent(m) && !headOf.has(m._id)).map((m) => m.content)).toEqual(kept);
      const tail = shapeSettleTail([...rows].reverse());
      expect(tail.filter((m) => m.role !== "note").map((m) => m.content)).toEqual(read);
      expect(tail.find((m) => m.isFinal)?.content).toBe(final);
    });
  }
});

describe("buildSettlePrompt / parseSettleReply", () => {
  const tail = shapeSettleTail([{ role: "assistant", content: "ok" }]);

  test("labels the final message and offers only done | needs_input | machine_wait | stalled", () => {
    const p = buildSettlePrompt(tail);
    expect(p).toContain("[FINAL MESSAGE — the settle]: ok");
    expect(p).toContain("VERDICT: <done | needs_input | machine_wait | stalled>");
    expect(p).not.toMatch(/\bdormant\b/);
  });

  test("shows what the person asked for and the agent's pin ahead of the conversation", () => {
    const p = buildSettlePrompt(tail, { requests: ["Fix the login bug", "and ship it"], pin: { status: "done", text: "Login fixed" } });
    expect(p).toContain("- Fix the login bug\n- and ship it");
    expect(p).toContain("The status the agent pinned (done)\nLogin fixed");
    expect(p.indexOf("Login fixed")).toBeLessThan(p.indexOf("[FINAL MESSAGE"));
    expect(buildSettlePrompt(tail)).not.toContain("The status the agent pinned");
  });

  test("names the person, the ask they have not answered, and another agent's message", () => {
    const wake = shapeSettleTail([{ role: "assistant", content: "Noted, the build is green." }, { role: "user", content: '<session-message from="jx7abcd">green</session-message>' }]);
    const p = buildSettlePrompt(wake, { requests: [], people: ["Ada"], openAsk: "Choose blue or green for the sign" });
    expect(p).toContain("The person is Ada:");
    expect(p).toContain("they have not written since\nChoose blue or green for the sign");
    expect(p).toContain("Another agent: <session-message");
    expect(p).not.toContain("User: ");
  });

  test("an ask stays open over a machine's turn, until its person writes", () => {
    const row = { settle_verdict: "needs_input", settle_verdict_wording: SETTLE_WORDING, settle_verdict_at: 10, settle_ask: { need: "decision", text: "Pick one" }, last_turn_origin: "machine" } as const;
    expect(unansweredAsk(row)).toBe("Pick one");
    expect(unansweredAsk({ ...row, last_person_turn_at: 5 })).toBe("Pick one");
    expect(unansweredAsk({ ...row, last_person_turn_at: 11 })).toBeNull();
    expect(unansweredAsk({ ...row, last_turn_origin: "person" })).toBeNull();
    expect(unansweredAsk({ ...row, settle_ask: { text: "Tell the agent to go on" } })).toBeNull();
    expect(unansweredAsk({ ...row, settle_verdict: "machine_wait" })).toBeNull();
  });

  test("parses the reply and ignores anything but the four verdicts, a stall being its person's to restart", () => {
    expect(parseSettleReply("ASKED: fix login\nLEFT: nothing\nVERDICT: done\nNEED: none\nSUMMARY: Shipped the fix")).toEqual({ verdict: "done", need: null, summary: "Shipped the fix" });
    expect(parseSettleReply("VERDICT: needs input\nNEED: decision\nSUMMARY: Choose an option")).toEqual({ verdict: "needs_input", need: "decision", summary: "Choose an option" });
    expect(parseSettleReply("VERDICT: machine wait\nSUMMARY: Waiting on CI").verdict).toBe("machine_wait");
    expect(parseSettleReply("VERDICT: stalled\nNEED: none\nSUMMARY: Tell it to run the native build")).toEqual({ verdict: "needs_input", need: null, stalled: true, summary: "Tell it to run the native build" });
    // A stale "dormant" (older prompt) is not a verdict: the row keeps its needs-input default.
    expect(parseSettleReply("VERDICT: dormant\nSUMMARY: Waiting on CI").verdict).toBeNull();
    expect(parseSettleVerdict("DONE")).toBe("done");
    // No VERDICT line: whole text is the summary, verdict null.
    expect(parseSettleReply("Deployed and verified")).toEqual({ verdict: null, need: null, summary: "Deployed and verified" });
  });
});

describe("settleRequests", () => {
  const user = (content: string) => ({ role: "user", content });

  test("keeps the opening prompt and the latest three, oldest first", () => {
    expect(settleRequests([user("e"), user("d"), user("c"), user("b"), user("a")], user("a"))).toEqual(["a", "c", "d", "e"]);
    expect(settleRequests([user("only")], user("only"))).toEqual(["only"]);
  });

  test("leaves out what machines delivered", () => {
    expect(settleRequests([user('<session-message from="jx7abcd">done here</session-message>'), user("ship it")], user("ship it"))).toEqual(["ship it"]);
  });
});

// The headline written after every settle used to replace the classifier's
// ask on the card, so a waiting session showed what it was about and never
// what it needed.
describe("settle_ask", () => {
  const settled = async (fields: Record<string, unknown>) => {
    const t = convexTest(schema, { "./_generated/server.ts": () => import("./_generated/server"),
      "./syncOutbox.ts": () => import("./syncOutbox"), "./idleSummary.ts": () => import("./idleSummary") });
    const conversation_id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      return await ctx.db.insert("conversations", { user_id, agent_type: "claude_code", session_id: "s-ask", started_at: S0, updated_at: S0, message_count: 3, is_private: true, status: "active" } as any);
    });
    const set = (args: Record<string, unknown>) => t.mutation(internal.idleSummary.setIdleSummary, { conversation_id, silent: true, ...args } as any);
    await set(fields);
    return { set, row: () => t.run((ctx) => ctx.db.get(conversation_id)) };
  };

  test("survives the headline and goes with the verdict that made it", async () => {
    const { set, row } = await settled({ settle_verdict: "needs_input", settle_need: "decision", idle_summary: "Pick the dashboard or the code default" });
    expect((await row())!.settle_ask).toEqual({ need: "decision", text: "Pick the dashboard or the code default" });
    await set({ idle_summary: "Deploy failure traced to a missing variable" });
    expect((await row())!.settle_ask).toEqual({ need: "decision", text: "Pick the dashboard or the code default" });
    await set({ settle_verdict: "done", settle_need: "none", idle_summary: "Shipped" });
    expect((await row())!.settle_ask).toBeUndefined();
  });
});

describe("a machine turn that ends unfinished under a dormant pin with a reminder set", () => {
  for (const [verdict, waits] of [["stalled", false], ["stalled\nNEED: step", true], ["needs_input", true]] as const)
    test(`${verdict.replace("\n", ", ")} ${waits ? "reaches the person" : "leaves it to the reminder"}`, async () => {
      const t = convexTest(schema, allModules);
      const at = Date.now() - 60_000;
      const conversation_id = await t.run(async (ctx) => {
        const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
        const id = await ctx.db.insert("conversations", {
          user_id, agent_type: "claude_code", session_id: "carry", started_at: at, updated_at: at,
          message_count: 2, last_message_role: "assistant", is_private: true, status: "active", armed_trigger_kind: "once",
          thread_state_status: "dormant", thread_state: "Waiting on CI", thread_state_at: at - 1_000,
          last_turn_at: at, last_turn_origin: "machine",
        } as any);
        await ctx.db.insert("managed_sessions", { session_id: "carry", user_id, pid: 1, started_at: at, last_heartbeat: Date.now(), conversation_id: id, agent_status: "idle", agent_status_updated_at: at } as any);
        return id;
      });
      const reply = parseSettleReply(`VERDICT: ${verdict}\nSUMMARY: Choose which region to deploy to`);
      await t.mutation(internal.idleSummary.setIdleSummary, { conversation_id, silent: true, idle_summary: reply.summary, settle_verdict: reply.verdict!, settle_need: reply.need ?? undefined, settle_stalled: reply.stalled });
      expect(await t.run(async (ctx) => placedNeedsInput(ctx, (await ctx.db.get(conversation_id))!))).toBe(waits);
    });
});

// ── Request golden ───────────────────────────────────────────────────────────
// The exact bodies generateIdleSummary posts, recorded from the code before
// settleRequest existed. Synthetic tails only (the repo is public), run through
// the real getMessagesForSummary query under convex-test so the 30-row window,
// the filters and the final-message shaping are all in the bytes.
const S0 = 1_760_000_000_000;
type SettleRow = {
  role: "user" | "assistant";
  content?: string;
  tool_calls?: Array<{ id: string; name: string; input: string }>;
  tool_results?: Array<{ tool_use_id: string; content: string }>;
};
const settleFixtures: Array<{ name: string; rows: SettleRow[] }> = [
  {
    name: "asks-a-choice",
    rows: [
      { role: "user", content: "Find out why the deploy failed" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", name: "Bash", input: "{}" }] },
      { role: "user", tool_results: [{ tool_use_id: "a", content: "exit 1" }] },
      { role: "assistant", content: 'The deploy failed on a missing env var. Two ways forward: set it in the dashboard, or default it in code. Which do you want — "dashboard" or "code"?' },
    ],
  },
  {
    name: "long-report-past-window",
    rows: [
      ...Array.from({ length: 34 }, (_, i): SettleRow =>
        i % 3 === 2
          ? { role: "user", tool_results: [{ tool_use_id: `r${i}`, content: "ok" }] }
          : { role: i % 3 === 0 ? "user" : "assistant", content: `Turn ${i}: ${"context about the audit scope and the files read. ".repeat(10)}` }),
      { role: "user", content: "[Request interrupted by user]" },
      {
        role: "assistant",
        content: `Audit done.\n\`\`\`cast-canvas\n<div>${"cell ".repeat(400)}</div>\n\`\`\`\n${"Finding: the cache key ignores the team. ".repeat(60)}\n\`\`\`ts\n${"const x = 1;\n".repeat(60)}\`\`\`\nThree risks remain; the report lists each with a fix.`,
      },
    ],
  },
  {
    name: "halted-mid-call",
    rows: [
      { role: "user", content: "Ship the OTA and then the native build" },
      { role: "assistant", content: "OTA is live. Now the native build:" },
      { role: "assistant", content: "", tool_calls: [{ id: "b", name: "Bash", input: "{\"command\":\"eas build\"}" }] },
    ],
  },
];

const isPrompt = (row: SettleRow) => row.role === "user" && isNavigableUserMessage(row as any);

describe("settle request golden", () => {
  const fetchStub = captureFetch();
  beforeEach(() => fetchStub.install());
  afterEach(() => fetchStub.restore());

  test("generateIdleSummary posts the recorded body for each fixture", async () => {
    const actual: GoldenCase[] = [];
    for (const fx of settleFixtures) {
      const t = convexTest(schema, { "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"), "./idleSummary.ts": () => import("./idleSummary"),
  // Every model call asks the vendor guard (lib/vendorGuard) through this query.
  "./vendorCoverage.ts": () => import("./vendorCoverage") });
      const conversation_id = await t.run(async (ctx) => {
        const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
        const id = await ctx.db.insert("conversations", {
          user_id, agent_type: "claude_code", session_id: `s-${fx.name}`, started_at: S0, updated_at: S0,
          message_count: fx.rows.length, is_private: true, status: "active",
        } as any);
        for (const [i, row] of fx.rows.entries()) await ctx.db.insert("messages", { conversation_id: id, timestamp: S0 + i * 1000, ...row, ...(isPrompt(row) ? { nav_prompt: true } : {}) } as any);
        return id;
      });
      fetchStub.bodies.length = 0;
      await t.action(internal.idleSummary.generateIdleSummary, { conversation_id });
      expect(fetchStub.bodies.length).toBe(1);
      actual.push({ case: fx.name, body: fetchStub.bodies[0] });
    }
    expect(actual).toEqual(recordGolden("settle", actual));
  });
});

describe("a model that does not answer", () => {
  let n = 0;
  const run = async (model: ReturnType<typeof slowModel>) => {
    const t = convexTest(schema, { "./_generated/server.ts": () => import("./_generated/server"),
      "./syncOutbox.ts": () => import("./syncOutbox"), "./idleSummary.ts": () => import("./idleSummary"),
      "./sessionInsights.ts": () => import("./sessionInsights"), "./jobLag.ts": () => import("./jobLag"), "./vendorCoverage.ts": () => import("./vendorCoverage") });
    const id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const id = await ctx.db.insert("conversations", { user_id, agent_type: "claude_code", session_id: `slow-${n++}`, started_at: S0, updated_at: S0, message_count: 2, is_private: true, status: "active" } as any);
      await ctx.db.insert("messages", { conversation_id: id, timestamp: S0, role: "user", content: "Fix the login test", nav_prompt: true } as any);
      await ctx.db.insert("messages", { conversation_id: id, timestamp: S0 + 1000, role: "assistant", content: "The login test is fixed." } as any);
      return id;
    });
    model.install();
    try {
      const started = Date.now();
      await t.action(internal.idleSummary.generateIdleSummary, { conversation_id: id });
      return { took: Date.now() - started, conv: (await t.run((ctx) => ctx.db.get(id)))! };
    } finally {
      model.restore();
    }
  };
  const settled = () => new Response(JSON.stringify({ content: [{ type: "text", text: "SUMMARY: Fixed the login test." }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));

  test("the live check gives up after a minute and writes nothing, as when the call fails", async () => {
    const model = slowModel(() => null);
    const { took, conv } = await run(model);
    expect(model.calls).toHaveLength(1);
    expect(took).toBeGreaterThanOrEqual(60_000);
    expect(took).toBeLessThan(65_000);
    expect(conv.idle_summary).toBeUndefined();
    expect(conv.settle_verdict).toBeUndefined();
  });

  test("the insight inside it gets only what is left of the job's 90 seconds", async () => {
    const model = slowModel((call) => call === 0 ? (clock) => { clock.pass(55_000); return settled(); } : null);
    const { took, conv } = await run(model);
    expect(model.calls).toHaveLength(2);
    const insight = model.calls[1]!;
    expect(insight.ended_at! - insight.at).toBeLessThanOrEqual(35_100);
    expect(took).toBeGreaterThanOrEqual(89_000);
    expect(took).toBeLessThan(95_000);
    // The settle's own answer is kept.
    expect(conv.idle_summary).toBe("Fixed the login test.");
  });
});

// The evals hold a tail, not a database: settleRequest over the same rows,
// shaped the same way, must post the bytes the action posts.
describe("settle request from rows", () => {
  test("settleRequest(shapeSettleTail(rows)) equals the golden", () => {
    const golden = loadGolden("settle");
    for (const fx of settleFixtures) {
      const newestFirst = [...fx.rows].reverse().slice(0, SETTLE_TAIL_MESSAGES);
      const prompts = fx.rows.filter(isPrompt);
      const context = { requests: settleRequests([...prompts].reverse(), prompts[0]), pin: null, people: ["Fixture"] };
      const body = goldenBody(settleRequest(shapeSettleTail(newestFirst), context));
      expect(body).toBe(golden.find((g) => g.case === fx.name)!.body);
    }
  });
});

// The classifier's gate: a declared park (dormant, waiting) outranks it, and a
// done claim is checked, not trusted (shared doneClaimRefuted).
describe("classifySettle gate", () => {
  const run = async (agent_status: string, extra: Record<string, unknown> = {}) => {
    const t = convexTest(schema, { "./_generated/server.ts": () => import("./_generated/server"), "./idleSummary.ts": () => import("./idleSummary") });
    const conversation_id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const id = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: `s-${agent_status}`, started_at: S0, updated_at: S0,
        message_count: 3, is_private: true, status: "active", ...extra,
      } as any);
      await ctx.db.insert("managed_sessions", { session_id: `s-${agent_status}`, user_id, pid: 1, started_at: S0, last_heartbeat: S0, conversation_id: id, agent_status } as any);
      return id;
    });
    return await t.mutation(internal.idleSummary.classifySettle, { conversation_id });
  };

  test("parked and done turns are checked for unanswered questions", async () => {
    expect(await run("done")).toEqual({ scheduled: true });
    expect(await run("idle")).toEqual({ scheduled: true });
    expect(await run("dormant")).toEqual({ scheduled: true });
    expect(await run("waiting", { thread_state_status: "blocked" })).toEqual({ scheduled: true });
    expect(await run("waiting")).toEqual({ scheduled: true });
    expect(await run("working")).toEqual({ scheduled: false, reason: "status_working" });
  });

  test("a nested worker is skipped unless its lead's close adopted it into the inbox (ct-113549)", async () => {
    expect(await run("idle", { is_subagent: true })).toEqual({ scheduled: false, reason: "subagent" });
    expect(await run("idle", { is_subagent: true, inbox_adopted_at: S0 })).toEqual({ scheduled: true });
  });

  test("a nested worker that stands as a card of its own is judged (jx75s5t5, jx7fh44z, jx78gq7t)", async () => {
    // Its wait reached its person, until a message follows.
    expect(await run("idle", { is_subagent: true, wait_up_count: 3 })).toEqual({ scheduled: true });
    expect(await run("idle", { is_subagent: true, wait_up_count: 2 })).toEqual({ scheduled: false, reason: "subagent" });
    const t = convexTest(schema, allModules);
    const ids = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const team_id = await ctx.db.insert("teams", { name: "Fixture", created_at: S0, invite_code: "x", features: { session_owners: true } } as any);
      const add = async (name: string, extra: Record<string, unknown>) => {
        const id = await ctx.db.insert("conversations", { user_id, team_id, agent_type: "claude_code", session_id: name, started_at: S0, updated_at: S0, message_count: 3, is_private: true, status: "active", ...extra } as any);
        await ctx.db.insert("managed_sessions", { session_id: name, user_id, pid: 1, started_at: S0, last_heartbeat: S0, conversation_id: id, agent_status: "idle" } as any);
        return id;
      };
      const lead = await add("lead", {});
      const child = { is_subagent: true, parent_conversation_id: lead };
      const owned = await add("owned", child);
      await ctx.db.insert("session_owners", { conversation_id: owned, user_id, added_at: S0, added_by: user_id } as any);
      return {
        rides: await add("rides", child), owned,
        released: await add("released", { ...child, parent_released_at: S0 }),
        finished: await add("finished", { ...child, parent_released_at: S0, thread_state: "Done", thread_state_status: "done", thread_state_at: S0, last_turn_origin: "machine" }),
      };
    });
    const check = (conversation_id: any) => t.mutation(internal.idleSummary.classifySettle, { conversation_id });
    expect(await check(ids.rides)).toEqual({ scheduled: false, reason: "subagent" });
    expect(await check(ids.owned)).toEqual({ scheduled: true });
    expect(await check(ids.released)).toEqual({ scheduled: true });
    expect(await check(ids.finished)).toEqual({ scheduled: false, reason: "subagent" });
  });

  test("a check is told whose answer each open card waits for: the session's own, and those it names in its team", async () => {
    const t = convexTest(schema, allModules);
    const conversation_id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Theo" } as any);
      const mara = await ctx.db.insert("users", { name: "Mara" } as any);
      const team_id = await ctx.db.insert("teams", { name: "Fixture", created_at: S0, invite_code: "x" } as any);
      const conv = (name: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", { user_id, team_id, agent_type: "claude_code", session_id: name, started_at: S0, updated_at: S0, message_count: 1, is_private: true, status: "active", ...extra } as any);
      const id = await conv("asker", { thread_state: "Waits on sd-2, sd-3 and sd-4", thread_state_status: "dormant", thread_state_at: S0 });
      const other = await conv("other");
      const card = (short_id: string, extra: Record<string, unknown>) => ctx.db.insert("session_decisions", { conversation_id: other, session_id: "other", user_id, team_id, short_id, question: "q", options: [], blocking: true, status: "pending", created_at: S0, holder: { kind: "user", id: mara }, ...extra } as any);
      await card("sd-1", { conversation_id: id, holder: { kind: "user", id: user_id } });
      await card("sd-2", {});
      await card("sd-3", { status: "answered" });
      await card("sd-4", { user_id: mara, team_id: undefined });
      await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Waiting on the cards.", timestamp: S0 } as any);
      return id;
    });
    const read = await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id });
    expect(read!.context.cards).toEqual([{ id: "sd-1", holder: "Theo" }, { id: "sd-2", holder: "Mara" }]);
  });
});

for (const status of ["waiting", "dormant"]) {
  test(`a ${status} reminder surfaces a question and a late reply cannot bury a new pin`, async () => {
    const t = convexTest(schema, allModules);
    const at = Date.now() - 60_000;
    const conversation_id = await t.run(async ctx => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const id = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: "park", started_at: at, updated_at: at,
        message_count: 2, is_private: true, status: "active", armed_trigger_kind: "once",
        thread_state_status: "dormant", thread_state: "Reminder set", thread_state_at: at,
      } as any);
      await ctx.db.insert("managed_sessions", { session_id: "park", user_id, pid: 1, started_at: at, last_heartbeat: Date.now(), conversation_id: id, agent_status: status, agent_status_updated_at: at } as any);
      await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Which date should I book?", timestamp: at } as any);
      await scheduleNeedsInputCheck(ctx, id, status, at);
      return id;
    });
    const jobs = await t.run(ctx => ctx.db.system.query("_scheduled_functions").collect());
    expect(jobs.some(j => j.name.includes("classifySettle"))).toBe(true);
    expect(await t.mutation(internal.idleSummary.classifySettle, { conversation_id, status_ts: at })).toEqual({ scheduled: true });
    const snapshot = await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id });
    expect(snapshot!.context.people).toEqual(["Fixture"]);
    const { verdict, need, summary } = parseSettleReply("VERDICT: needs_input\nNEED: decision\nSUMMARY: Choose a date to book");
    const args = { conversation_id, revision: snapshot!.revision, silent: true };
    await t.mutation(internal.idleSummary.setIdleSummary, { ...args, settle_verdict: verdict!, settle_need: need!, idle_summary: summary });
    expect(await t.run(async ctx => placedNeedsInput(ctx, (await ctx.db.get(conversation_id))!))).toBe(true);
    await t.run(ctx => ctx.db.patch(conversation_id, { thread_state_status: "blocked", thread_state_at: at + 1, thread_state: "I need access" }));
    await t.mutation(internal.idleSummary.setIdleSummary, { ...args, settle_verdict: "machine_wait" });
    expect((await t.run(ctx => ctx.db.get(conversation_id)))!.settle_verdict).toBe("needs_input");
  });
}

// Turns the agent passed on, over the real query and action: a settle reads past them, however many there are.
describe("a session whose newest turns were passed on", () => {
  const wake = '<session-message from="jx7bm3n" intent="inform">\nCI is green.\n</session-message>';
  const row = (role: string, content: string, over = {}) => ({ role, content, ...over });
  const passed = [row("user", wake), row("assistant", "[pass]")];
  const passes = (n: number) => Array(n).fill(passed).flat();
  const working = row("assistant", "", { tool_calls: [{ id: "t1", name: "Bash", input: "{}" }] });
  const person = row("user", "Approved, go on");
  const at = Date.now() - 3 * 3_600_000;

  /** A question the pin was set on, then `rows`, one a second. */
  async function seeded(rows: any[], over = {}) {
    const t = convexTest(schema, allModules);
    const conversation_id = await t.run(async (ctx) => {
      const user_id = await ctx.db.insert("users", { name: "Fixture" } as any);
      const id = await ctx.db.insert("conversations", {
        user_id, agent_type: "claude_code", session_id: "pin", started_at: at, updated_at: at + rows.length * 1000, message_count: rows.length + 1, is_private: true, status: "active",
        thread_state_status: "blocked", thread_state: "Waiting for approval", thread_state_at: at, last_turn_at: at + 1000, last_turn_origin: "machine", ...over,
      } as any);
      await ctx.db.insert("messages", { conversation_id: id, role: "assistant", content: "Shall I ship it?", timestamp: at - 1000 } as any);
      for (const [i, r] of rows.entries()) await ctx.db.insert("messages", { conversation_id: id, ...r, timestamp: at + (i + 1) * 1000, ...(r.role === "user" ? { nav_prompt: true } : {}) } as any);
      return id;
    });
    const snapshot = async () => (await t.query(internal.idleSummary.getMessagesForSummary, { conversation_id }))!;
    return { t, conversation_id, snapshot, conv: async () => (await t.run((ctx) => ctx.db.get(conversation_id)))! };
  }

  test("the pin and the last words both stand, on either side of the tail's edge", async () => {
    // The first pass took a step, so the answered wake is what falls off the edge first.
    const answered = [row("user", wake), row("assistant", "The release is live."), row("user", wake), working, row("assistant", "[pass]")];
    for (const more of [0, 11, 12, 13, 14, 29, SETTLE_TAIL_MESSAGES * 2]) {
      const { tail, context } = await (await seeded([...answered, ...passes(more)])).snapshot();
      expect([more, tail.find((m) => m.isFinal)?.content, context.pin?.text]).toEqual([more, "The release is live.", "Waiting for approval"]);
    }
  });

  test("an ask from before verdicts named their wording is read past the passes up to that verdict", async () => {
    const asked = [row("assistant", "Which of the two dates should I book?"), ...passes(SETTLE_TAIL_MESSAGES)];
    const later = [row("user", wake), row("assistant", "Logged the box.")];
    const { tail, context } = await (await seeded([...asked, ...later], { settle_verdict: "needs_input", settle_verdict_at: at + asked.length * 1000, settle_ask: { need: "decision", text: "Choose a date" } })).snapshot();
    expect(tail.filter((m) => m.role === "assistant").map((m) => m.content)).toEqual(["Shall I ship it?", "Which of the two dates should I book?", "Logged the box."]);
    expect(context.openAsk).toBeNull();
  });

  test("a provider's stop among the passes is not the agent's last word", async () => {
    // One tail holds the stop and the passes after it, and not the words before.
    const stop = [row("user", wake), row("assistant", "You've hit your weekly limit · resets Jan 6, 2027, 10am (UTC)")];
    const { tail } = await (await seeded([row("user", wake), row("assistant", "The release is live."), ...stop, ...passes(SETTLE_TAIL_MESSAGES / 2 - 1)])).snapshot();
    expect(tail.find((m) => m.isFinal)?.content).toBe("The release is live.");
  });

  const model = (text: string) => slowModel(() => new Response(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } })));
  async function settle(rows: any[], over = {}) {
    const s = await seeded(rows, over);
    const asked = model("VERDICT: done\nNEED: none\nSUMMARY: Shipped the release.");
    asked.install();
    try { await s.t.action(internal.idleSummary.generateIdleSummary, { conversation_id: s.conversation_id, silent: true }); } finally { asked.restore(); }
    return { calls: asked.calls.length, conv: await s.conv() };
  }

  test("a tail of nothing but passes still gets a verdict on the words before it", async () => {
    const { calls, conv } = await settle([person, row("assistant", "The release is live."), ...passes(SETTLE_TAIL_MESSAGES)]);
    expect([calls, conv.settle_verdict, conv.idle_summary]).toEqual([1, "done", "Shipped the release."]);
    expect(conv.settle_verdict_at!).toBeGreaterThanOrEqual(conv.updated_at);
  });

  test("past the furthest read the verdict reached among the passes holds, and an older one does not", async () => {
    const rows = passes(SETTLE_SCAN_ROWS / 2 + 10);
    const ask = { need: "decision" as const, text: "Approve the release" };
    const was = { settle_verdict: "needs_input", settle_ask: ask, idle_summary: "A headline" };
    const held = await settle(rows, { ...was, settle_verdict_at: at + (rows.length - 1) * 1000 });
    expect([held.calls, held.conv.settle_verdict, held.conv.settle_ask]).toEqual([0, "needs_input", ask]);
    expect(held.conv.settle_verdict_at!).toBeGreaterThanOrEqual(held.conv.updated_at);
    // What the agent stopped short of keeps saying so: a wake may still resume it.
    const stalled = { stalled: true, text: "Tell it to finish the release" };
    expect((await settle(rows, { ...was, settle_ask: stalled, settle_verdict_at: at + (rows.length - 1) * 1000 })).conv.settle_ask).toEqual(stalled);
    // It was judged by the wording it names, or by one from before they had names, so the current one still has it to judge.
    for (const settle_verdict_wording of [undefined, 1]) {
      const { conv } = await settle(rows, { ...was, settle_verdict_at: at + (rows.length - 1) * 1000, settle_verdict_wording });
      expect([conv.settle_verdict_wording, conv.settle_verdict_at! >= conv.updated_at]).toEqual([settle_verdict_wording, true]);
    }
    const old = await settle(rows, { ...was, settle_verdict_at: at + 1000 });
    expect([old.calls, old.conv.settle_verdict_at]).toEqual([0, at + 1000]);
  });

  // Enough passes to fill one tail, then a turn that ended with no words to read.
  const picture = { ...person, content: "", images: [{ media_type: "image/png", storage_id: "s1" }] };
  for (const [name, after] of Object.entries({
    "a picture the agent stopped working on": [picture, working],
    "a picture nobody answered": [picture],
    "an interruption": [{ ...person, content: "[Request interrupted by user]" }],
    "a call that never returned": [working],
  })) {
    test(`a done verdict from before is not renewed over ${name}`, async () => {
      const quiet = passes(SETTLE_TAIL_MESSAGES);
      const settle_verdict_at = at + quiet.length * 1000;
      const { calls, conv } = await settle([...quiet, ...after], { settle_verdict: "done", settle_verdict_at });
      expect([calls, conv.settle_verdict_at]).toEqual([0, settle_verdict_at]);
      expect(conv.settle_verdict_at!).toBeLessThan(conv.updated_at);
    });
  }

  test("a wake the agent stopped working on is judged afresh", async () => {
    const quiet = passes(SETTLE_TAIL_MESSAGES);
    const { calls } = await settle([...quiet, row("user", wake), working], { settle_verdict: "done", settle_verdict_at: at + quiet.length * 1000 });
    expect(calls).toBe(1);
  });
});
