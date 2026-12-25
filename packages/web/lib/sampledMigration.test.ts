import { expect, test } from "bun:test";
import type { InboxSession } from "../store/inboxStore";
import { sampledMigrationCandidates } from "./sampledMigration";
import { eligibilityFor } from "./migrationPlan";

test("only the viewer's independent sessions sampled on this source can be selected", () => {
  const session = { _id: "conv", session_id: "abc", user_id: "me", owner_device_id: "mac", title: "Sync", agent_type: "claude" } as InboxSession;
  const rows = [session, ...[{ user_id: "other" }, { owner_device_id: "other" }, { session_id: "missing" },
    { inbox_pinned_at: 1 }, { inbox_killed_at: 1 }, { status: "completed" }, { migration_batch_id: "pending" },
    { parent_conversation_id: "parent" }, { is_subagent: true }, { workflow_run_id: "run" }].map(p => ({ ...session, ...p }))];
  const ids = new Set(["abc"]);
  expect(sampledMigrationCandidates(rows, undefined, "mac", ids)).toEqual([]);
  const result = sampledMigrationCandidates(rows, "me", "mac", ids);
  expect(result.map(c => c.title)).toEqual(["Sync"]);
  expect(eligibilityFor(result[0], { device_id: "cloud", is_remote: true, online: true },
    [{ device_id: "mac", is_remote: false, online: true }]).ok).toBe(true);
});
