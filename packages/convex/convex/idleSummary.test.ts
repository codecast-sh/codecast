import { scheduleNeedsInputCheck } from "./managedSessions";
import { allModules } from "./testModules.testkit";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { isNavigableUserMessage } from "./userMessagesFilter";
import { slowModel } from "./lib/modelClock.testkit";
import { captureFetch, goldenBody, recordGolden, loadGolden, type GoldenCase } from "./__golden__/golden.testkit";
import { placedNeedsInput, buildSettlePrompt, parseSettleReply, parseSettleVerdict, settleRequest, settleRequests, shapeFinalMessage, shapeSettleTail, unansweredAsk, SETTLE_FINAL_HEAD_CHARS, SETTLE_FINAL_TAIL_CHARS, SETTLE_CONTEXT_CHARS, SETTLE_TAIL_MESSAGES } from "./idleSummary";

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
    expect(p).toContain("The person is Ada.");
    expect(p).toContain("they have not written since\nChoose blue or green for the sign");
    expect(p).toContain("Another agent: <session-message");
    expect(p).not.toContain("User: ");
  });

  test("an ask stays open over a machine's turn, until its person writes", () => {
    const row = { settle_verdict: "needs_input", settle_verdict_wording: 1, settle_verdict_at: 10, settle_ask: { need: "decision", text: "Pick one" }, last_turn_origin: "machine" } as const;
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
