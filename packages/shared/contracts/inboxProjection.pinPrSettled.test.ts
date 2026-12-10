import { describe, expect, test } from "bun:test";
import { deriveLiveAt, inboxEpoch } from "./inboxProjection";
import { pinAskSettledByPrs, pinNamedPrNumbers, placeProjectableRow } from "./inboxPlacement";

// ct-108490: a blocked pin whose ask a pull request settled ("PR #25326 is out
// of the queue; re-add it", then #25326 merged) stops filing under Needs you
// without the agent repinning. The rule is narrow: only when every PR the pin
// names is one the session links, and each merged or closed.

const EPOCH = inboxEpoch(1_800_000_000_000);
const HOUR = 60 * 60 * 1000;
const PIN = "PR #25326 is out of the queue; the test that blocked it is now fixed on main\nYou: re-add PR #25326 to the merge queue";

// An idle session the daemon still reports, pinned blocked six hours ago.
function blocked(threadState: string | null = PIN, extra: Record<string, unknown> = {}) {
  const facts = {
    _id: "shepherd", status: "active", title: "Shepherd #25326", message_count: 40,
    updated_at: EPOCH - 6 * HOUR, agent_status: "idle", agent_status_updated_at: EPOCH - 6 * HOUR,
    last_heartbeat: EPOCH - 5_000, daemon_alive_until: EPOCH + 60_000,
    thread_state: threadState, thread_state_status: "blocked", thread_state_at: EPOCH - 6 * HOUR,
    ...extra,
  };
  return { ...facts, ...deriveLiveAt(facts as any, EPOCH) };
}
const place = (row: ReturnType<typeof blocked>, prs: Array<{ number: number; state: string }>) =>
  placeProjectableRow({ ...row, pin_pr_settled: pinAskSettledByPrs(row, prs) } as any, false, EPOCH);

describe("a blocked pin a pull request settled", () => {
  test("the reported case: the named PR merged, so the session files under Done", () => {
    expect(place(blocked(), [{ number: 25326, state: "merged" }])).toEqual({ bucket: "done", work_state: "done" });
    expect(place(blocked(), [{ number: 25326, state: "closed" }, { number: 25400, state: "open" }]).bucket).toBe("done");
  });

  test("a stopped process behind the settled pin files under Done, not as a dead agent", () => {
    const stopped = blocked(PIN, { agent_status: "stopped" });
    expect(place(stopped, [{ number: 25326, state: "merged" }]).bucket).toBe("done");
    expect(place(stopped, [{ number: 25326, state: "open" }]).bucket).toBe("needs_input");
  });

  test("still Needs you: the named PR open, a different linked PR merged, no PR named, no PR linked", () => {
    expect(place(blocked(), [{ number: 25326, state: "open" }]).bucket).toBe("needs_input");
    expect(place(blocked(), [{ number: 25327, state: "merged" }]).bucket).toBe("needs_input");
    expect(place(blocked("Waiting on the signing key\nYou: add it to the repo secrets"), [{ number: 25326, state: "merged" }]).bucket).toBe("needs_input");
    expect(place(blocked(), []).bucket).toBe("needs_input");
  });

  test("a pin naming two PRs settles only when both have merged or closed", () => {
    const two = blocked("PR #1 and PR #2 need re-queueing");
    expect(place(two, [{ number: 1, state: "merged" }, { number: 2, state: "open" }]).bucket).toBe("needs_input");
    expect(place(two, [{ number: 1, state: "merged" }]).bucket).toBe("needs_input");
    expect(place(two, [{ number: 1, state: "merged" }, { number: 2, state: "closed" }]).bucket).toBe("done");
  });

  test("only a blocked pin is settled by a PR: other declarations keep their own rules", () => {
    for (const status of ["dormant", "done", "working", null]) {
      expect(pinAskSettledByPrs({ thread_state: PIN, thread_state_status: status }, [{ number: 25326, state: "merged" }])).toBe(false);
    }
    expect(pinNamedPrNumbers(PIN)).toEqual([25326]);
    expect(pinNamedPrNumbers("ct-108490 and pl-88")).toEqual([]);
  });
});
