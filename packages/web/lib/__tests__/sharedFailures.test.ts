import { expect, test } from "bun:test";
import { groupSharedFailures } from "../sessionStatus";

// ct-107612: rows that failed for one reason group under the word their cards
// read (statusFailure); a different failure and an ask stay out.
const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;
const row = (id: string, extra: Record<string, unknown>) => ({
  _id: id, message_count: 40, started_at: NOW - 30 * HOUR, updated_at: NOW - 22 * HOUR, last_heartbeat: NOW - 22 * HOUR, ...extra,
});
const stuck = (id: string) => row(id, { agent_status: "idle", is_idle: false, is_unresponsive: true, last_role_is_user: true });

test("six unresponsive rows, a usage-limit row and an ask make one group of six", () => {
  const six = ["a", "b", "c", "d", "e", "f"].map(stuck);
  const limited = row("limited", { agent_status: "idle", is_idle: true, last_heartbeat: NOW - 1_000, pending_api_error: true, pending_api_error_kind: "limit" });
  const asking = row("asking", { agent_status: "idle", is_idle: true, last_heartbeat: NOW - 1_000, settle_verdict: "needs_input" });
  const groups = groupSharedFailures([six[0], limited, ...six.slice(1), asking] as any[], NOW);
  expect(groups.map((g) => g.label)).toEqual(["Unresponsive"]);
  expect(groups[0].rows.map((r) => r._id)).toEqual(["a", "b", "c", "d", "e", "f"]);
});

test("a failure only one row has makes no group", () => {
  expect(groupSharedFailures([stuck("a")] as any[], NOW)).toEqual([]);
});
