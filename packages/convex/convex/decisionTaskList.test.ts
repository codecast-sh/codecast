import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { taskDecisionsCore } from "./decisionTaskList";

// A task page reads every decision bound to its task that the viewer may read (ct-108164): a change held at a team's
// gate, asked by a teammate's session, included; another task's, a trial's and one the viewer cannot read left out.

const ME = "users_me" as any;
const MATE = "users_mate" as any;
const OUTSIDER = "users_out" as any;
const TEAM = "teams_t" as any;
const NOW = 1_800_000_000_000;

function fixture() {
  const decision = (id: string, extra: Record<string, unknown> = {}) => ({
    _id: id, short_id: id.replace("session_decisions_", "sd-"), conversation_id: "conversations_team", session_id: "s", user_id: MATE, team_id: TEAM,
    question: "q", options: [{ label: "Approve merge" }, { label: "Drop" }], blocking: true, status: "pending", created_at: NOW, task_id: "tasks_t", ...extra,
  });
  return {
    users: [{ _id: ME, name: "Me" }, { _id: MATE, name: "Mate" }, { _id: OUTSIDER, name: "Out" }],
    teams: [{ _id: TEAM }],
    team_memberships: [
      { _id: "m1", user_id: ME, team_id: TEAM, role: "member" },
      { _id: "m2", user_id: MATE, team_id: TEAM, role: "member" },
    ],
    conversations: [
      { _id: "conversations_team", session_id: "s1", user_id: MATE, team_id: TEAM, team_visibility: "full" },
      { _id: "conversations_private", session_id: "s2", user_id: MATE, team_id: TEAM, is_private: true },
    ],
    tasks: [
      { _id: "tasks_t", short_id: "ct-1", user_id: MATE, team_id: TEAM, workspace: `team:${TEAM}`, title: "t", status: "in_review", task_type: "task", priority: "medium" },
      { _id: "tasks_other", short_id: "ct-2", user_id: MATE, team_id: TEAM, workspace: `team:${TEAM}`, title: "o", status: "open", task_type: "task", priority: "medium" },
    ],
    session_decisions: [
      decision("session_decisions_gate", { workflow_run_id: "workflow_runs_r", station: "Decide", asked_user_ids: [MATE] }),
      decision("session_decisions_answered", { status: "answered", resolved_at: NOW }),
      decision("session_decisions_private", { conversation_id: "conversations_private", asked_user_ids: [MATE] }),
      decision("session_decisions_trial", { trial: true }),
      decision("session_decisions_elsewhere", { task_id: "tasks_other" }),
    ],
    decision_inbox: [],
    session_owners: [],
  };
}

const ctx = () => ({ db: makeFakeDb(fixture(), { indexes: schemaIndexes(schema as any) }) }) as any;
const ids = (rows: { _id: string }[]) => rows.map((r) => r._id).sort();

describe("taskDecisionsCore", () => {
  test("a teammate's run gate on the task and its settled decisions, not another task's, a trial's or a private session's", async () => {
    expect(ids(await taskDecisionsCore(ctx(), ME, "tasks_t" as any))).toEqual(["session_decisions_answered", "session_decisions_gate"]);
  });

  test("a viewer who cannot read the task gets nothing", async () => {
    expect(await taskDecisionsCore(ctx(), OUTSIDER, "tasks_t" as any)).toEqual([]);
  });
});
