// The priorities pass reads only the places the person types (lib/priorityPassSchedule personTyped): a worker's pins
// alone bring nothing in, a plan never files or names an untyped session, a teammate's typing is not the owner's, and a
// fork counts once its owner types after the fork point.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import type { MergePlan } from "./lib/priorityPass";
import { applyPlan } from "./priorityPassRun";
import { DAY, H, pass, stubModel, world } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const model = stubModel();
afterEach(() => setSystemTime());

describe("only the places the person types", () => {
  /** An untyped `cast spawn` worker of Ana's team session, and a session she typed in before the window that only pins in it. */
  const typedWorld = async () => {
    const w = await world();
    const worker = await w.t.run((ctx) => ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: "jx7wrkr", short_id: "jx7wrkr", title: "Worker", first_prompt: "brief", team_id: w.acme, is_private: false, team_visibility: "full",
      started_at: w.now - DAY, updated_at: w.now - H, message_count: 3, status: "active", is_subagent: true, parent_conversation_id: w.teamConv, spawned_by_conversation_id: w.teamConv,
    } as any));
    return { ...w, worker };
  };

  test("a worker nobody typed in never enters a pass on its pins; a session the person typed in before still does on its pins alone", async () => {
    const w = await typedWorld();
    await w.pin(w.ana, w.worker, w.now - H, "Worker progress");
    await w.pin(w.ana, w.teamConv, w.now - H, "Grader faults at 12%");
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(read.input.sessions.map((s: PassSession) => s.id)).toEqual(["jx7team"]);
    expect(read.input.sessions[0].pin_events).toEqual([{ at: w.now - H, text: "Grader faults at 12%" }]);
    // Once Ana types in the worker, its pins are read too.
    await w.send(w.ana, w.worker, w.now - 50 * 60_000, "also cover the timeout path");
    const after = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    const worker = after.input.sessions.find((s: PassSession) => after.conversations[s.id] === w.worker);
    expect(worker?.pin_events).toEqual([{ at: w.now - H, text: "Worker progress" }]);
  });

  test("a plan never files a session nobody typed in, nor names it in a milestone's refs", async () => {
    const w = await typedWorld();
    await w.send(w.ana, w.teamConv, w.now - H, "get grader faults under ten percent");
    const refs = [{ kind: "session", id: "jx7team" }, { kind: "session", id: "jx7wrkr" }];
    const plan = (session: string): MergePlan => ({
      creates: [{ ref: "new-1", title: "Trusted evals", summary: "", status: "active", ai_rank: 1, serves: null, steps: [{ key: "s1", title: "Grader under 10%", tier: "critical", tier_set_by: "pass", refs, done: false }], last_active_at: w.now, first_seen_at: w.now, pass_at: w.now } as any],
      updates: [], merges: [], sessions: [{ session: "jx7team", priority: "new-1", step_key: null }, { session, priority: "new-1", step_key: null }], unmap: [], notes: [], rewritten: [],
    });
    await w.t.mutation(pass.applyPlan, { user_id: w.ana, workspace: w.team, started_at: w.now, from_cursor: 1, cursor_at: 2, model: "m", plan: plan("jx7wrkr") });
    const [created] = await w.priorities();
    expect((await w.conversation(w.teamConv))?.priority_id).toBe(created._id);
    expect((await w.conversation(w.worker))?.priority_id).toBeUndefined();
    expect(created.steps[0].refs).toEqual([{ kind: "session", id: "jx7team" }]);
  });

  test("a teammate typing in the person's session is not the person typing there", async () => {
    const w = await typedWorld();
    await w.send(w.ben, w.worker, w.now - 2 * H, "ben drops a note in Ana's worker");
    await w.pin(w.ana, w.worker, w.now - H, "Worker progress");
    const read = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(read.input.sessions).toEqual([]);
  });

  test("a fork its owner typed in at the terminal counts, though it logs no send; one holding only the parent's copied history does not", async () => {
    const w = await typedWorld();
    const fork = await w.t.run(async (ctx) => {
      await ctx.db.insert("messages", { conversation_id: w.teamConv, role: "user", content: "the fork point", message_uuid: "fork-pt", timestamp: w.now - 5 * H } as any);
      const fork = await ctx.db.insert("conversations", {
        user_id: w.ana, agent_type: "claude_code", session_id: "jx7fork", short_id: "jx7fork", title: "Fork", first_prompt: "copied", team_id: w.acme, is_private: false, team_visibility: "full",
        started_at: w.now - 6 * H, updated_at: w.now - H, message_count: 3, status: "active", parent_conversation_id: w.teamConv, parent_message_uuid: "fork-pt",
      } as any);
      // The parent's history up to the fork point, copied into the fork's transcript.
      await ctx.db.insert("messages", { conversation_id: fork, role: "user", content: "an ask typed in the parent before the fork", timestamp: w.now - 6 * H } as any);
      await ctx.db.insert("messages", { conversation_id: fork, role: "user", content: "the fork point", message_uuid: "fork-pt", timestamp: w.now - 5 * H } as any);
      await ctx.db.insert("messages", { conversation_id: fork, role: "assistant", content: "On it.", timestamp: w.now - 4 * H } as any);
      return fork;
    });
    await w.pin(w.ana, fork, w.now - H, "Fork progress");
    const before = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(before.input.sessions).toEqual([]);
    await w.t.run((ctx) => ctx.db.insert("messages", { conversation_id: fork, role: "user", content: "branch off and try the timeout path instead", timestamp: w.now - 3 * H } as any));
    const after = await w.t.query(pass.passInputs, { user_id: w.ana, workspace: w.team });
    expect(after.input.sessions.map((s: PassSession) => after.conversations[s.id])).toEqual([fork]);
  });
});
