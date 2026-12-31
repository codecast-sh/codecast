// What the priorities pass tells the model about sessions and calls, and the
// calibration replay (priorityPassInputs.ts, priorityPassEval.ts).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Id } from "./_generated/dataModel";
import { DAY, H, pass, proposal, stubModel, world } from "./priorityPassRun.testkit";
import { PRIORITY_PASS_CAPS, PRIORITY_PASS_SYSTEM, type MergePlan, type PriorityPassInput } from "./lib/priorityPass";
import { applyPlanInMemory, readTask } from "./priorityPassEval";

setDefaultTimeout(60_000);

const model = stubModel();

describe("what the model is told about sessions and calls", () => {
  test("a standing role's seat reads as a role; a session another started (a worker) never reaches the pass; a fork and a session filed under a role are the person's own", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const orgRole = await ctx.db.insert("org_roles", {
        short_id: "or-1", scope_type: "user", scope_user_id: w.ana, host_user_id: w.ana, name: "Infrastructure", handle: "infra",
        scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: w.ana }, status: "active", trust: "direct",
        caps: { hands_per_day: 10, wakes_per_day: 10, tokens_per_day: 1_000_000, line_on: true }, created_by: w.ana, created_at: 1, updated_at: 1,
      } as any);
      const conv = (short_id: string, fields: Record<string, unknown>) => ctx.db.insert("conversations", {
        user_id: w.ana, team_id: w.acme, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: short_id, short_id,
        title: `Session ${short_id}`, started_at: 1, updated_at: 1, message_count: 1, status: "active", ...fields,
      } as any);
      for (const c of [
        await conv("jx7role", { standing_role_id: orgRole }),
        await conv("jx7work", { parent_conversation_id: w.teamConv }),
        await conv("jx7fork", { parent_conversation_id: w.teamConv, parent_message_uuid: "m-1" }),
        await conv("jx7file", { org_role_id: orgRole }),
      ]) {
        const message = await ctx.db.insert("messages", { conversation_id: c, role: "user", content: "x", timestamp: w.now - H } as any);
        await ctx.db.insert("user_sends", { user_id: w.ana, conversation_id: c, message_id: message, timestamp: w.now - H, words: 1, text: "work", clipped: false } as any);
      }
    });
    await w.send(w.ana, w.teamConv, w.now - H, "work");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const kinds = Object.fromEntries(input.sessions.map((s: any) => [s.id, s.kind]));
    expect(kinds).toEqual({ jx7role: "role", jx7fork: "session", jx7file: "session", jx7team: "session" });
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    expect(model.prompts[0]).toContain('## Session jx7role · "Session jx7role" · role ·');
    expect(model.prompts[0]).not.toContain("## Session jx7work");
    expect(model.prompts[0]).toContain('## Session jx7fork · "Session jx7fork" · last active');
  });

  /** Calls in a room on Ana's team-visible session, which every teammate may read. */
  async function callWorld() {
    const w = await world();
    await w.t.run((ctx) => ctx.db.patch(w.acme, { features: { priorities: true, calls: true } } as any));
    const call = (short_id: string, speaker: Id<"users">, landed: number, fields: Record<string, unknown> = {}) => w.t.run((ctx) => ctx.db.insert("transcripts", {
      room_key: `session:${w.teamConv}`, team_id: w.acme, started_by: w.ben, status: "ended", started_at: landed - 30 * 60_000, ended_at: landed - 60_000, summary_at: landed,
      routes: [], last_seq: 0, short_id, title: `Call ${short_id}`, participants: [{ id: String(speaker), name: "someone" }],
      summary: `We agreed the grader ships (${short_id}).`, action_items: [`Ana ships the grader (${short_id})`], ...fields,
    } as any));
    return { w, call };
  }

  test("calls the person was in whose summary landed since the cursor come with their summary and action items; others' calls and older ones do not", async () => {
    const { w, call } = await callWorld();
    await call("cl-1", w.ana, w.now - 2 * H);
    await call("cl-2", w.ben, w.now - 2 * H);
    await call("cl-3", w.ana, w.now - 20 * DAY);
    await w.send(w.ana, w.teamConv, w.now - H, "work");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.calls).toEqual([{ id: "cl-1", title: "Call cl-1", at: w.now - 2 * H, summary: "We agreed the grader ships (cl-1).", action_items: ["Ana ships the grader (cl-1)"] }]);
    expect((await w.t.query(pass.passInputs, { user_id: w.ana, workspace: `user:${w.ana}` })).input.calls).toEqual([]);
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    expect(model.prompts[0]).toContain("# Calls they were in since the last pass\n## Call cl-1 · \"Call cl-1\"");
    expect(model.prompts[0]).toContain("- [cl-1.1] Ana ships the grader (cl-1)");
    expect(model.prompts[0]).not.toContain("cl-2");
  });

  test("a call carries what the person said on it (their turns as lines, short ones left out, a voice key a person named as them counted) and the tasks made from it for them in this workspace", async () => {
    const { w, call } = await callWorld();
    const id = await call("cl-1", w.ana, w.now - 2 * H, { speakers: [{ key: "spk:1", user_id: w.ana, source: "person" }, { key: "spk:2", user_id: w.ana, source: "voice" }] });
    await w.t.run(async (ctx) => {
      const seg = (seq: number, who: string, text: string) => ctx.db.insert("transcript_segments", { transcript_id: id, seq, speaker_id: who, speaker_name: "x", text, t0: seq * 1_000, t1: seq * 1_000 + 900 } as any);
      await seg(1, String(w.ana), "Okay.");
      await seg(2, String(w.ben), "How is the deploy work going?");
      await seg(3, String(w.ana), "Deploys and change flows are blocking");
      await seg(4, String(w.ana), "Yeah.");
      await seg(5, "spk:1", "my other projects right now.");
      await seg(6, String(w.ben), "Let's pair after.");
      await seg(7, "spk:2", "A voice match guessed this was Ana.");
      await seg(8, String(w.ana), "Sounds good, after lunch then.");
      const task = (short_id: string, assignee: Id<"users">, workspace: string) => ctx.db.insert("tasks", { short_id, title: `Task ${short_id}`, status: "open", assignee: String(assignee), workspace, from_call: id, created_at: 1, updated_at: 1 } as any);
      await task("ct-1", w.ana, w.team);
      await task("ct-2", w.ben, w.team);
      await task("ct-3", w.ana, `user:${w.ana}`);
    });
    await w.send(w.ana, w.teamConv, w.now - H, "work");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const started = w.now - 2 * H - 30 * 60_000;
    expect(input.calls[0].said).toEqual([
      { at: started + 3_000, lines: ["Deploys and change flows are blocking", "my other projects right now."] },
      { at: started + 8_000, lines: ["Sounds good, after lunch then."] },
    ]);
    expect(input.calls[0].tasks).toEqual([{ short_id: "ct-1", title: "Task ct-1", status: "open" }]);
    await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    expect(model.prompts[0]).toContain("Deploys and change flows are blocking my other projects right now.\n- ");
    expect(model.prompts[0]).toContain('Tasks made from it for them: ct-1 "Task ct-1" (open)');
  });

  test("words and tasks are read only for the calls a prompt shows, the newest", async () => {
    const { w, call } = await callWorld();
    const n = PRIORITY_PASS_CAPS.calls + 1;
    for (let i = 0; i < n; i++) {
      const id = await call(`cl-${i}`, w.ana, w.now - (2 * H + (n - i) * 60_000));
      await w.t.run((ctx) => ctx.db.insert("transcript_segments", { transcript_id: id, seq: 1, speaker_id: String(w.ana), speaker_name: "x", text: `I said this on call ${i}.`, t0: 0, t1: 1 } as any));
    }
    await w.send(w.ana, w.teamConv, w.now - H, "work");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.calls.map((c: any) => [c.id, !!c.said])).toEqual(Array.from({ length: n }, (_, i) => [`cl-${i}`, i > 0]));
  });

  test("only calls the whole team may read: not a private huddle, not a people room, a recording only once shared", async () => {
    const { w, call } = await callWorld();
    const people = `dm:${[String(w.ana), String(w.ben)].sort().join(":")}`;
    const rec = (n: number) => `rec:9f8e7d6c-1234-4abc-9def-0123456789a${n}`;
    await call("cl-open", w.ana, w.now - 2 * H);
    await call("cl-priv", w.ana, w.now - 2 * H, { private: true });
    await call("cl-dm", w.ana, w.now - 2 * H, { room_key: people });
    await call("cl-rec", w.ana, w.now - 2 * H, { room_key: rec(1), started_by: w.ana });
    await call("cl-recsh", w.ana, w.now - 2 * H, { room_key: rec(2), started_by: w.ana, rec_shared: true });
    await w.send(w.ana, w.teamConv, w.now - H, "work");
    const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(input.calls.map((c: any) => c.id).sort()).toEqual(["cl-open", "cl-recsh"]);
  });

  test("a call alone is enough for a pass", async () => {
    const { w, call } = await callWorld();
    await call("cl-only", w.ana, w.now - 2 * H);
    expect((await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team })).status).toBe("ok");
    expect(model.prompts[0]).toContain("## Call cl-only ");
  });

  test("in a chunked first pass each call reaches exactly one prompt, the one whose window holds it", async () => {
    const { w, call } = await callWorld();
    const N = 70;
    const at = (i: number) => w.now - 10 * DAY + i * 60 * 60_000;
    await w.t.run(async (ctx) => {
      for (let i = 0; i < N; i++) {
        const short_id = `jx7c${String(i).padStart(3, "0")}`;
        const conv = await ctx.db.insert("conversations", {
          user_id: w.ana, team_id: w.acme, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: short_id, short_id,
          title: `Chunk ${short_id}`, first_prompt: "p".repeat(1_500), idle_summary: "s".repeat(600), started_at: 1, updated_at: 1, message_count: 3, status: "active",
        } as any);
        for (let j = 0; j < 7; j++) {
          const timestamp = at(i) - (7 - j) * 1_000;
          const message = await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: "x", timestamp } as any);
          await ctx.db.insert("user_sends", { user_id: w.ana, conversation_id: conv, message_id: message, timestamp, words: 100, text: `${short_id} ${"t".repeat(590)}`, clipped: false } as any);
        }
      }
    });
    const calls = [5, 35, 65].map((i) => `cl-at${i}`);
    for (const [k, i] of [5, 35, 65].entries()) await call(calls[k], w.ana, at(i) + 30_000);
    let r = await w.t.action(pass.runPass, { user_id: w.ana, workspace: w.team });
    for (let guard = 0; r.chained && guard < 6; guard++) {
      const jobs = (await w.t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j: any) => j.name.includes("runPass"));
      r = await w.t.action(pass.runPass, jobs[jobs.length - 1].args[0]);
    }
    expect(model.prompts.length).toBeGreaterThan(1);
    for (const id of calls) expect(model.prompts.filter((p) => p.includes(`## Call ${id} `))).toHaveLength(1);
  });

  test("a calibration replay shows each call once, in the chunk whose window holds it", async () => {
    const { w, call } = await callWorld();
    await w.send(w.ana, w.oldConv, w.now - 3 * DAY, "first");
    await w.send(w.ana, w.teamConv, w.now - 2 * DAY, "second");
    await call("cl-early", w.ana, w.now - 2.5 * DAY);
    await call("cl-late", w.ana, w.now - DAY);
    await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 3.5 * DAY, window_end: w.now, chunk: 1 });
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts.map((p) => ["cl-early", "cl-late"].filter((id) => p.includes(`## Call ${id} `)))).toEqual([["cl-early"], ["cl-late"]]);
  });
});


describe("evalPass", () => {
  test("runs from empty over the window and writes nothing: no priority, no mapping, no run row", async () => {
    const w = await world();
    // A priority the person already has is not part of a calibration pass.
    await w.t.run((ctx) => ctx.db.insert("priorities", { user_id: w.ana, workspace: w.team, short_id: "pri-60", title: "Already here", summary: "", status: "active", ai_rank: 1, first_seen_at: 1, last_active_at: 1, pass_at: 1, created_at: 1, updated_at: 1 }));
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "get grader faults under ten percent");
    await w.send(w.ana, w.oldConv, w.now - 30 * DAY, "before the window");
    model.reply = () => JSON.stringify({ priorities: [proposal()], unassigned: [] });

    const r = await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY, window_end: w.now });
    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain("(none yet)");
    expect(model.prompts[0]).not.toContain("before the window");
    // The replay names sessions by conversation id across chunks (a short id is shared by other conversations).
    expect(r.sessions_read).toEqual([{ id: String(w.teamConv), title: "Session jx7team" }]);
    expect(r.cost_usd).toBeGreaterThan(0);
    expect(r.resume).toBeUndefined();
    expect(r.priorities).toHaveLength(1);
    expect(r.priorities[0]).toMatchObject({ short_id: "pri-1", title: "Trusted evals", status: "active", sessions: [{ id: String(w.teamConv) }] });

    expect((await w.priorities()).map((p: any) => p.short_id)).toEqual(["pri-60"]);
    expect((await w.conversation(w.teamConv))?.priority_id).toBeUndefined();
    expect(await w.runs()).toEqual([]);
  });

  test("chunks chain oldest first: each chunk's priorities are the next chunk's existing ones", async () => {
    const w = await world();
    await w.send(w.ana, w.oldConv, w.now - 2 * DAY, "start the grader work");
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    model.reply = () => model.prompts.length === 1
      ? JSON.stringify({ priorities: [proposal({ sessions: ["jx7old"] })], unassigned: [] })
      : JSON.stringify({ priorities: [proposal({ short_id: "pri-1", sessions: ["jx7team"] })], unassigned: [] });

    const r = await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY, window_end: w.now, chunk: 1 });
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[0]).toContain("start the grader work");
    expect(model.prompts[0]).not.toContain("get grader faults under ten percent");
    expect(model.prompts[1]).toContain('pri-1 · "Trusted evals"');
    expect(model.prompts[1]).toContain("get grader faults under ten percent");
    expect(model.prompts[1]).not.toContain("start the grader work");
    expect(r.outputs.map((o: any) => o.sessions)).toEqual([[String(w.oldConv)], [String(w.teamConv)]]);
    expect(r.priorities).toHaveLength(1);
    expect(r.priorities[0].sessions.map((s: any) => s.id).sort()).toEqual([String(w.oldConv), String(w.teamConv)].sort());
    expect(await w.priorities()).toEqual([]);
    expect(await w.runs()).toEqual([]);
  });

  test("a given system prompt replaces the pass's for that replay alone; the user turn is unchanged", async () => {
    const w = await world();
    await w.send(w.ana, w.teamConv, w.now - 2 * H, "get grader faults under ten percent");
    const sent: Array<{ system: string; prompt: string }> = [];
    const stub = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init: { body: string }) => {
      const body = JSON.parse(init.body);
      sent.push({ system: body.system, prompt: body.messages[0].content });
      return stub(url as any, init as any);
    }) as unknown as typeof fetch;
    const args = { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY, window_end: w.now };
    await w.t.action(pass.evalPass, { ...args, system: "Candidate prompt v2." });
    await w.t.action(pass.evalPass, args);
    expect(sent.map((s) => s.system)).toEqual(["Candidate prompt v2.", PRIORITY_PASS_SYSTEM]);
    expect(sent[0]!.prompt).toBe(sent[1]!.prompt);
  });

  test("a replay stepped through time: each call's end resumes the next, which reads only what moved since and holds the priorities so far", async () => {
    const w = await world();
    await w.send(w.ana, w.oldConv, w.now - 2 * DAY, "start the grader work");
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    model.reply = () => model.prompts.length === 1
      ? JSON.stringify({ priorities: [proposal({ sessions: ["jx7old"] })], unassigned: [] })
      : JSON.stringify({ priorities: [proposal({ short_id: "pri-1", sessions: ["jx7team"] })], unassigned: [] });
    const args = { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY };

    const first = await w.t.action(pass.evalPass, { ...args, window_end: w.now - DAY });
    expect(first.resume).toBeUndefined();
    expect(first.end).toMatchObject({ cursor_at: w.now - DAY, next_id: 1 });
    // Nothing moved in the next step: no model call, and the state stands.
    const quiet = await w.t.action(pass.evalPass, { ...args, window_end: w.now - 12 * H, resume: first.end });
    expect(model.prompts).toHaveLength(1);
    expect(quiet.priorities).toEqual(first.priorities);
    const second = await w.t.action(pass.evalPass, { ...args, window_end: w.now, resume: quiet.end });

    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[0]).toContain("start the grader work");
    expect(model.prompts[0]).not.toContain("get grader faults under ten percent");
    expect(model.prompts[1]).toContain('pri-1 · "Trusted evals"');
    expect(model.prompts[1]).toContain("get grader faults under ten percent");
    expect(model.prompts[1]).not.toContain("start the grader work");
    expect(second.priorities).toHaveLength(1);
    expect(second.priorities[0].sessions.map((s: any) => s.id).sort()).toEqual([String(w.oldConv), String(w.teamConv)].sort());
    expect(await w.priorities()).toEqual([]);
  });

  test("a replay sees each session as it stood at its now: the first title, no idle summary, a task's status then, a pull request merged only if it had merged; a live pass sees them as they are", async () => {
    const w = await world();
    // The replay's now is after the rows below are written (a link counts from when it was made) and before the later changes.
    const then = w.now + H;
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.teamConv, { earlier_titles: ["Grader work"], idle_summary: "Shipped the grader fix" } as any);
      const task = await ctx.db.insert("tasks", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "ct-1", title: "Fix the grader", task_type: "task", priority: "medium", source: "human", status: "done", created_from_conversation: w.teamConv, created_at: 1, updated_at: 1 } as any);
      // A busy task: its status changes come after 60 other edits, and the latest is after the replay's now.
      for (let i = 0; i < 60; i++) await ctx.db.insert("task_history", { task_id: task, actor_type: "agent", action: "updated", field: "description", old_value: "a", new_value: "b", created_at: w.now - 5 * H + i });
      await ctx.db.insert("task_history", { task_id: task, actor_type: "agent", action: "updated", field: "status", old_value: "open", new_value: "in_progress", created_at: w.now - 3 * H });
      await ctx.db.insert("task_history", { task_id: task, actor_type: "agent", action: "updated", field: "status", old_value: "in_progress", new_value: "done", created_at: w.now + 2 * H });
      // Inserted last but stamped earliest: order is by created_at.
      await ctx.db.insert("task_history", { task_id: task, actor_type: "system", action: "updated", field: "status", old_value: "open", new_value: "open", created_at: w.now - 4 * H });
      const pr = await ctx.db.insert("pull_requests", { team_id: w.acme, github_pr_id: 1, repository: "acme/app", number: 7, title: "Grader", body: "", state: "merged", author_github_username: "ana", linked_session_ids: [w.teamConv], created_at: w.now - 5 * H, merged_at: w.now + 2 * H, updated_at: 1 } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: w.teamConv, tier: "committed", pr_number: 7, team_id: w.acme });
      await ctx.db.patch(w.teamConv, { pr_status: { pr_id: pr, repository: "acme/app", number: 7, state: "merged" } } as any);
      // Opened after the replay's now.
      const later = await ctx.db.insert("pull_requests", { team_id: w.acme, github_pr_id: 2, repository: "acme/app", number: 8, title: "Follow-up", body: "", state: "open", author_github_username: "ana", linked_session_ids: [w.teamConv], created_at: w.now + 2 * H, updated_at: 1 } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: later, conversation_id: w.teamConv, tier: "committed", pr_number: 8, team_id: w.acme });
    });
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    const session = async (now?: number) => {
      const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team, window_start: w.now - DAY, ...(now ? { now } : {}) });
      return input.sessions.find((s: any) => s.id === "jx7team");
    };

    expect(await session(then)).toMatchObject({ title: "Grader work", idle_summary: null, tasks: [{ short_id: "ct-1", status: "in_progress" }], prs: [{ ref: "acme/app#7", merged: false }] });
    const live = await session();
    expect(live).toMatchObject({ title: "Session jx7team", idle_summary: "Shipped the grader fix", tasks: [{ short_id: "ct-1", status: "done" }] });
    expect(live.prs).toEqual([{ ref: "acme/app#7", merged: true }, { ref: "acme/app#8", merged: false }]);
  });

  test("a session's pull requests are those the pass's person reads: its own, its runs' and its linked ones", async () => {
    const w = await world();
    const insertPr = (ctx: any, team_id: Id<"teams">, repository: string, number: number) => ctx.db.insert("pull_requests", { team_id, github_pr_id: number, repository, number, title: "Sample", body: "", state: "open", author_github_username: "ana", linked_session_ids: [], created_at: w.now - H, updated_at: 1 } as any);
    const other = await w.t.run(async (ctx) => {
      const other = await ctx.db.insert("teams", { name: "Other sample", created_at: 1 } as any);
      await insertPr(ctx, w.acme, "acme/app", 1);
      const own = await insertPr(ctx, other, "other/app", 1);
      const linked = await insertPr(ctx, other, "other/app", 2);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: linked, conversation_id: w.teamConv, tier: "committed", pr_number: 2, team_id: other });
      await ctx.db.patch(w.teamConv, { pr_status: { pr_id: own, repository: "other/app", number: 1, state: "open", at: 1, team_id: other } } as any);
      for (const [repository, number] of [["acme/app", 9], ["other/app", 3], ["solo/app", 4]] as const) {
        await ctx.db.insert("workflow_runs", { user_id: w.ana, spawner_conversation_id: w.teamConv, status: "completed", node_statuses: [], created_at: 1, updated_at: 1, pr: { repository, number, first_head_sha: "a", head_sha: "a", at: w.now - H } } as any);
      }
      return other;
    });
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    const refs = async () => {
      const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team, window_start: w.now - DAY });
      return input.sessions.find((s: any) => s.id === "jx7team").prs.map((p: any) => p.ref).sort();
    };
    // solo/app belongs to no team here, so it stays with the person whose run opened it.
    expect(await refs()).toEqual(["acme/app#9", "solo/app#4"]);
    await w.t.run((ctx) => ctx.db.insert("team_memberships", { team_id: other, user_id: w.ana, role: "member", joined_at: 1 } as any));
    expect(await refs()).toEqual(["acme/app#9", "other/app#1", "other/app#2", "other/app#3", "solo/app#4"]);
  });

  test("a replay sees each session's pin as it stood at the window's end, with its status; a live pass sees the pin as it is", async () => {
    const w = await world();
    const end = w.now - 2 * DAY;
    const pinAt = (conversation: Id<"conversations">, at: number, text: string, status: string) =>
      w.t.run((ctx) => ctx.db.insert("thread_state_events", { conversation_id: conversation, user_id: w.ana, at, text, status } as any));
    await w.send(w.ana, w.teamConv, end - 2 * H, "get grader faults under ten percent");
    await w.send(w.ana, w.oldConv, end - 2 * H, "start the deploy work");
    await w.send(w.ana, w.personalConv, end - 2 * H, "tidy the notes");
    // teamConv: pinned inside the window, re-pinned after it.
    await pinAt(w.teamConv, end - H, "Grader faults at 20%", "blocked");
    // oldConv: pinned before the window opened, re-pinned after it.
    await pinAt(w.oldConv, end - 10 * DAY, "Deploy plan written", "done");
    await pinAt(w.oldConv, w.now - H, "Deploys live", "done");
    // personalConv: pinned before the window, cleared from the web after it (no event, no time).
    await pinAt(w.personalConv, end - 10 * DAY, "Notes half tidied", "working");
    await w.t.run(async (ctx) => {
      await ctx.db.patch(w.teamConv, { thread_state: "Grader faults shipped, done", thread_state_status: "done", thread_state_at: w.now - H } as any);
      await ctx.db.patch(w.oldConv, { thread_state: "Deploys live", thread_state_status: "done", thread_state_at: w.now - H } as any);
      await ctx.db.patch(w.personalConv, { thread_state: undefined, thread_state_status: undefined, thread_state_at: undefined } as any);
    });
    const pins = async (workspace: string, now?: number) => {
      const { input } = await w.t.query(pass.passInputs, { user_id: w.ana, workspace, window_start: end - 3 * DAY, ...(now ? { now } : {}) });
      return Object.fromEntries(input.sessions.map((s: any) => [s.id, s.pin]));
    };
    expect(await pins(w.team, end)).toMatchObject({
      jx7team: { text: "Grader faults at 20%", status: "blocked" },
      jx7old: { text: "Deploy plan written", status: "done" },
    });
    expect((await pins(`user:${w.ana}`, end)).jx7mine).toEqual({ text: "Notes half tidied", status: "working" });

    // A live pass sees each pin as it is now; a cleared one is gone.
    expect(await pins(w.team)).toMatchObject({
      jx7team: { text: "Grader faults shipped, done", status: "done" },
      jx7old: { text: "Deploys live", status: "done" },
    });
    expect((await pins(`user:${w.ana}`)).jx7mine).toBeNull();
  });
});

describe("the replay's tiers", () => {
  test("follow writeLinks: never a task whose priority stands, only an open one: never a done or canceled one", () => {
    const pri = { short_id: "pri-1", title: "Evals", summary: "", status: "active" as const, person_pos: null, ai_rank: 1, serves: null, tasks: [], plans: [], last_active_at: 1, sessions: [] };
    const tasks = [
      { short_id: "ct-1", title: "Mine", status: "open", priority: "medium" },
      { short_id: "ct-2", title: "Synced or a teammate's", status: "open", priority: "medium", person_chose: true },
      { short_id: "ct-3", title: "Done", status: "done", priority: "high" },
      { short_id: "ct-4", title: "Canceled", status: "dropped", priority: "medium" },
    ];
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-1", critical: true }, { id: "ct-2", critical: true }, { id: "ct-3", critical: false }, { id: "ct-4", critical: true }], plans: [], new_tasks: [] }],
    };
    const input = { person: "Ana", workspace: "Acme", now: 1, window_start: 0, priorities: [pri], initiatives: [], sessions: [], calls: [] } as PriorityPassInput;
    const after = applyPlanInMemory({ cursor_at: 0, priorities: [pri], tasks, next_id: 1 }, plan, input);
    expect(Object.fromEntries(after.tasks.map((t) => [t.short_id, t.priority]))).toEqual({ "ct-1": "high", "ct-2": "medium", "ct-3": "high", "ct-4": "medium" });
  });

  test("a task the replay lowered stays lowered when a later chunk's input shows it again with the priority it has now", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const id = await ctx.db.insert("tasks", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "ct-101", title: "Leftover", task_type: "task", priority: "high", source: "agent", status: "open", created_from_conversation: w.oldConv, created_at: 1, updated_at: 1 } as any);
      await ctx.db.insert("entity_conversations", { user_id: w.ana, team_id: w.acme, entity_type: "task", entity_id: String(id), conversation_id: w.teamConv, relationship: "work", created_at: 1 } as any);
    });
    await w.send(w.ana, w.oldConv, w.now - 2 * DAY, "start the grader work");
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    model.reply = () => model.prompts.length === 1
      ? JSON.stringify({ priorities: [proposal({ sessions: ["jx7old"], tasks: [{ id: "ct-101", critical: false }] })], unassigned: [] })
      : JSON.stringify({ priorities: [proposal({ short_id: "pri-1", sessions: ["jx7team"] })], unassigned: [] });
    // The replay reads rows made by its now, the action's start: let the clock pass the inserts (several land in one millisecond).
    await Bun.sleep(5);
    const r = await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY, window_end: w.now, chunk: 1 });
    expect(model.prompts).toHaveLength(2);
    // Under its priority and under the session that shows it.
    expect(model.prompts[1].match(/ct-101 "Leftover" \(open, medium\)/g)).toHaveLength(2);
    expect(r.priorities[0].tasks).toMatchObject([{ short_id: "ct-101", priority: "medium" }]);
  });

  test("once the replay holds a task, a later read refreshes its status but never its priority", () => {
    const tasks = new Map([["ct-1", { short_id: "ct-1", title: "Grade", status: "open", priority: "medium" }]]);
    readTask(tasks, { short_id: "ct-1", title: "Grade it", status: "done", priority: "high" });
    readTask(tasks, { short_id: "ct-2", title: "New", status: "open", priority: "high" });
    expect([...tasks.values()]).toEqual([
      { short_id: "ct-1", title: "Grade it", status: "done", priority: "medium" },
      { short_id: "ct-2", title: "New", status: "open", priority: "high" },
    ]);
  });

  test("a linked plan carries its tasks: its counts, its critical path, and a lowered leftover with no link of its own", () => {
    const pri = { short_id: "pri-1", title: "Evals", summary: "", status: "active" as const, person_pos: null, ai_rank: 1, serves: null, tasks: [], plans: [], last_active_at: 1, sessions: [] };
    const tasks = [
      { short_id: "ct-1", title: "Leftover", status: "open", priority: "high" },
      { short_id: "ct-2", title: "Landed", status: "done", priority: "high" },
      { short_id: "ct-3", title: "Canceled", status: "dropped", priority: "high" },
    ];
    const plans = [{ short_id: "pl-1", title: "Rollout", status: "active", tasks: ["ct-1", "ct-2", "ct-3"] }];
    const plan: MergePlan = {
      creates: [], updates: [], merges: [], sessions: [], unmap: [], notes: [], rewritten: [],
      links: [{ priority: "pri-1", tasks: [{ id: "ct-1", critical: false }], plans: ["pl-1"], new_tasks: [] }],
    };
    const input = { person: "Ana", workspace: "Acme", now: 1, window_start: 0, priorities: [pri], initiatives: [], sessions: [], calls: [] } as PriorityPassInput;
    const after = applyPlanInMemory({ cursor_at: 0, priorities: [pri], tasks, plans, next_id: 1 }, plan, input);
    const [p] = after.priorities;
    expect(p.tasks).toEqual([]);
    expect(p.plans).toEqual([{ short_id: "pl-1", title: "Rollout", status: "active", by: "pass", done: 1, total: 2 }]);
    // ct-1 lowered and unstarted, ct-2 done, ct-3 dropped: nothing in flight, so its work has stopped.
    expect(after.tasks.find((t) => t.short_id === "ct-1")?.priority).toBe("medium");
    expect(p.status).toBe("done");
    expect(after.settled).toEqual({ "pri-1": { finished: 1, in_flight: 0 } });
  });

  test("a replay reads a plan's tasks once a priority links it and shows its counts and open critical tasks to the next chunk", async () => {
    const w = await world();
    await w.t.run(async (ctx) => {
      const plan = await ctx.db.insert("plans", { user_id: w.ana, team_id: w.acme, workspace: w.team, short_id: "pl-1", title: "Rollout", status: "active", source: "human", created_at: 1, updated_at: 1 } as any);
      const base = { user_id: w.ana, team_id: w.acme, workspace: w.team, task_type: "task", priority: "high", source: "agent", plan_id: plan, created_at: 1, updated_at: 1 };
      await ctx.db.insert("tasks", { ...base, short_id: "ct-101", title: "Leftover", status: "open", created_from_conversation: w.oldConv } as any);
      await ctx.db.insert("tasks", { ...base, short_id: "ct-102", title: "Landed", status: "done" } as any);
    });
    await w.send(w.ana, w.oldConv, w.now - 2 * DAY, "start the rollout");
    await w.send(w.ana, w.teamConv, w.now - H, "rollout is in place");
    model.reply = () => model.prompts.length === 1
      ? JSON.stringify({ priorities: [proposal({ sessions: ["jx7old"], plans: ["pl-1"] })], unassigned: [] })
      : JSON.stringify({ priorities: [proposal({ short_id: "pri-1", sessions: ["jx7team"], tasks: [{ id: "ct-101", critical: false }] })], unassigned: [] });
    // The replay reads rows made by its now, the action's start: let the clock pass the inserts (several land in one millisecond).
    await Bun.sleep(5);
    const r = await w.t.action(pass.evalPass, { user_id: w.ana, workspace: w.team, window_start: w.now - 3 * DAY, window_end: w.now, chunk: 1 });
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[1]).toContain('pl-1 "Rollout" (active, 1 of 2 tasks done)');
    expect(model.prompts[1]).toContain('Open critical tasks of pl-1: ct-101 "Leftover" (open, high)');
    expect(r.priorities[0]).toMatchObject({ status: "done", tasks: [], plans: [{ short_id: "pl-1", done: 1, total: 2 }] });
  });
});
