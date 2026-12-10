import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { computeInboxSessions, computeSessionsLiveness, _resetChildAuqProbeCacheForTests } from "./conversations";
import { pinAskSettledByPrs, placeProjectableRow } from "@codecast/shared/contracts/inboxPlacement";
import { ME, H, NOW, EPOCH, conv, db } from "./conversations.projection.testkit";

// ct-108490: a session pinned blocked on "PR #25326 is out of the queue" files
// where the PR it names leaves it. The overlay, the CLI's inbox and the web
// replica (the shared rule over the PRs it holds) agree: Needs you while
// #25326 is open, Done once it merged, without the agent repinning.

let nowSpy: ReturnType<typeof spyOn>;
beforeEach(() => { nowSpy = spyOn(Date, "now").mockReturnValue(NOW); _resetChildAuqProbeCacheForTests(); });
afterEach(() => nowSpy.mockRestore());

const PIN = "PR #25326 is out of the queue; the test that blocked it is now fixed on main\nYou: re-add PR #25326 to the merge queue";

function tables(prState: string, via: "stack" | "shepherd") {
  const pr = { _id: "pull_requests_25326", number: 25326, repository: "codecast-sh/codecast", state: prState, title: "Fix the flaky queue test" };
  return {
    conversations: [conv("shepherd", {
      updated_at: EPOCH - 6 * H, message_count: 40, thread_state: PIN, thread_state_status: "blocked", thread_state_at: EPOCH - 6 * H,
      ...(via === "shepherd" ? { pr_status: { pr_id: pr._id, repository: pr.repository, number: 25326, state: prState, at: EPOCH - H } } : {}),
    })],
    managed_sessions: [{
      _id: "ms_shepherd", user_id: ME, conversation_id: "conversations_shepherd",
      last_heartbeat: EPOCH - 5_000, agent_status: "idle", agent_status_updated_at: EPOCH - 6 * H,
    }],
    pull_requests: [pr],
    pull_request_sessions: via === "stack" ? [{ _id: "prs_1", pull_request_id: pr._id, conversation_id: "conversations_shepherd", tier: "committed" }] : [],
  };
}

for (const via of ["stack", "shepherd"] as const) {
  test(`the overlay, the CLI inbox and the replica file the pin by its ${via} PR's state`, async () => {
    for (const [prState, expected] of [["open", "needs_input"], ["merged", "done"]] as const) {
      const t = tables(prState, via);
      const { liveness } = await computeSessionsLiveness({ db: db(t) }, ME as any);
      const cli = await computeInboxSessions({ db: db(t) }, ME as any, { show_all: true, projection: true });
      const row = cli.sessions.find((s: any) => s._id === "conversations_shepherd");
      const conversation = t.conversations[0] as any;
      const settled = pinAskSettledByPrs(conversation, [conversation.pr_status, ...(via === "stack" ? t.pull_requests : [])]);
      const replica = placeProjectableRow({ ...conversation, ...liveness.conversations_shepherd, pin_pr_settled: settled }, false, EPOCH);
      expect(liveness.conversations_shepherd).toMatchObject({ bucket: expected });
      expect(row).toMatchObject({ bucket: expected });
      expect(replica.bucket).toBe(expected);
    }
  });
}
