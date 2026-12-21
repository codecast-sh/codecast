import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { addComment as cliAddTaskComment, webAddComment } from "./tasks";
import { ALICE, BOB, TOKEN, conversation, context, call, as, rows, inbox } from "./testThreads";

// A flow's steps (critique, review, build) report to the flow: under the
// default agent-comment level their comments are the task's record, not news
// (threadReads taskCommentIsNews, postedByFlowStep).

const realNow = Date.now;
let tick = 1_000_000;
beforeAll(() => { Date.now = () => ++tick; });
afterAll(() => { Date.now = realNow; });

const setLevel = (ctx: any, userId: string, level: string) => {
  const user = ctx.db._tables.users.find((u: any) => u._id === userId);
  user.notification_preferences = { ...(user.notification_preferences ?? {}), task_agent_comments: level };
};

describe("flow-step task comments", () => {
  test("a flow step's review is the task's record, not news, unless it names you or you take every agent comment", async () => {
    const ctx = await context(ALICE);
    // A station carries no run stamp: it hangs under the run's log.
    ctx.db._tables.conversations.push(
      conversation("conversation-runlog", { team_id: undefined, session_id: "wf-run-1", workflow_run_id: "run-1", is_workflow_primary: true }),
      conversation("conversation-station", { team_id: undefined, session_id: "sess-station", parent_conversation_id: "conversation-runlog" }),
    );
    const stationPost = (text: string, comment_type?: string) =>
      call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text, comment_type, conversation_id: "sess-station" });
    await stationPost("Critique: two findings", "review");
    expect(rows(ctx).filter((r) => r.kind === "task")).toHaveLength(0);
    // A teammate's question files the thread; the station's verdicts after it never add to the count.
    await call(webAddComment, as(ctx, BOB), { short_id: "ct-1", text: "which key?" });
    await stationPost("Review: approved", "review");
    expect((await inbox(ctx)).entries[0].unread).toBe(1);
    await stationPost("@alice the build needs a key", "blocker");
    expect((await inbox(ctx)).entries[0]).toMatchObject({ unread: 2, for_you: true });
    // Every agent comment, the first critique included.
    setLevel(ctx, ALICE, "all");
    expect((await inbox(ctx)).entries[0].unread).toBe(4);
  });

  test("the run's own voice is not a step: a blocker from the run's log, or from a session that once ran a flow, is still news", async () => {
    const ctx = await context(ALICE);
    ctx.db._tables.conversations.push(
      conversation("conversation-runlog", { team_id: undefined, session_id: "wf-run-1", workflow_run_id: "run-1", is_workflow_primary: true }),
      conversation("conversation-ranflow", { team_id: undefined, session_id: "sess-ranflow", workflow_run_id: "run-2" }),
    );
    await call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text: "stays stopped", comment_type: "blocker", conversation_id: "wf-run-1" });
    await call(cliAddTaskComment, ctx, { api_token: TOKEN, short_id: "ct-1", text: "need a key", comment_type: "blocker", conversation_id: "sess-ranflow" });
    expect((await inbox(ctx)).entries[0].unread).toBe(2);
  });
});
