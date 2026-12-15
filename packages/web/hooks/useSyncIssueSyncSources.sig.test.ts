// The sources UI wakes on this signature. A source whose webhook was set up
// elsewhere must change it, or an open page keeps offering Set up where Rotate
// belongs.
import { expect, test } from "bun:test";
import { issueSyncSourceSig } from "./useSyncIssueSyncSources";

test("a webhook being set up or rotated changes the signature, and the bookkeeping that does not render does not", () => {
  const base = { status: "active", name: "Kanban", project_id: "p1", last_synced_at: 5 };
  const sig = (over: Record<string, unknown>) => issueSyncSourceSig({ ...base, ...over });
  expect(sig({ webhook_set: true })).not.toBe(sig({}));
  expect(sig({ webhook_set: true, webhook_set_at: 9 })).not.toBe(sig({ webhook_set: true, webhook_set_at: 8 }));
  expect(sig({ sync_cursor: { page: 3 } })).toBe(sig({}));
});
