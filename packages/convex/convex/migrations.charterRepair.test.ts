import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { performRepairCharterDocs } from "./migrations";

// A charter written through the role's update before the doc became its home
// landed on the row only (op-210, @escalations): the repair finds roles whose
// doc and row copy disagree and settles each by what the org log says wrote
// the row.

const TEAM = "teams_union";
const doc = (id: string, body: string, updated_at: number) => ({ _id: id, user_id: "u1", team_id: TEAM, title: "Charter", doc_type: "charter", content: `# Charter: Lead (@lead)\n\n${body}\n\n## Area\n- Escalations`, created_at: 1, updated_at });
const role = (id: string, short_id: string, handle: string, charter: string | undefined, charter_doc_id: string) => ({ _id: id, short_id, handle, name: handle, team_id: TEAM, status: "active", charter, charter_doc_id });

function fixtures() {
  return makeFakeDb({
    teams: [{ _id: TEAM, name: "Union" }],
    org_roles: [
      // op-210's shape: an accepted charter_edit wrote the row after the doc last changed.
      role("org_roles_esc", "or-10", "escalations", "Reads every escalation daily and closes each with an outcome.", "docs_esc"),
      // A row seeded before provisioning and never written since: the doc wins.
      role("org_roles_seed", "or-11", "seed", undefined, "docs_seed"),
      // A recorded write, then a hand edit of the doc: both moved.
      role("org_roles_both", "or-12", "both", "Row text from the role page.", "docs_both"),
      // In step: nothing to do.
      role("org_roles_ok", "or-13", "ok", "Same text.", "docs_ok"),
    ],
    docs: [
      doc("docs_esc", "Reads every escalation at least once a day. Where escalations come from: a long list.", 100),
      doc("docs_seed", "Seed works on behalf of Ashot.", 100),
      doc("docs_both", "Text a person typed into the doc later.", 900),
      doc("docs_ok", "Same text.", 100),
    ],
    doc_snapshots: [],
    doc_deltas: [],
    org_change_batches: [
      { _id: "org_change_batches_p", workspace: `team:${TEAM}`, door: "proposal", gesture: "accept_change", proposal: { id: "org_proposals_210", short_id: "op-210" }, created_at: 500 },
      { _id: "org_change_batches_s", workspace: `team:${TEAM}`, door: "settings", gesture: "save", created_at: 400 },
    ],
    org_changes: [
      { _id: "org_changes_old", batch: "org_change_batches_p", workspace: `team:${TEAM}`, seq: 1, kind: "role_edit", subject: { type: "role", id: "org_roles_esc" }, before: { charter: null }, after: { charter: "An earlier charter." }, created_at: 300 },
      { _id: "org_changes_esc", batch: "org_change_batches_p", workspace: `team:${TEAM}`, seq: 2, kind: "role_edit", subject: { type: "role", id: "org_roles_esc" }, before: { charter: "An earlier charter." }, after: { charter: "Reads every escalation daily and closes each with an outcome." }, created_at: 500 },
      { _id: "org_changes_both", batch: "org_change_batches_s", workspace: `team:${TEAM}`, seq: 3, kind: "role_edit", subject: { type: "role", id: "org_roles_both" }, before: { charter: null }, after: { charter: "Row text from the role page." }, created_at: 400 },
    ],
  });
}

describe("repairCharterDocs", () => {
  test("a dry run lists op-210's shape and every other disagreement, and writes nothing", async () => {
    const db = fixtures();
    const out = await performRepairCharterDocs({ db }, {});
    expect(out.dryRun).toBe(true);
    expect(out.rows.map((r) => [r.role, r.action, r.written_by?.door ?? null, r.written_by?.proposal ?? null])).toEqual([
      ["or-10", "to_doc", "proposal", "op-210"],
      ["or-11", "to_row", null, null],
      ["or-12", "conflict", "settings", null],
    ]);
    expect((await db.get("docs_esc" as any)).content).toContain("Where escalations come from");
    expect((await db.get("org_roles_seed" as any)).charter).toBeUndefined();
  });

  test("a real run puts the approved text in the doc, brings stale copies to the doc, and leaves a conflict alone", async () => {
    const db = fixtures();
    await performRepairCharterDocs({ db }, { dryRun: false });
    expect((await db.get("docs_esc" as any)).content).toBe("# Charter: Lead (@lead)\n\nReads every escalation daily and closes each with an outcome.\n\n## Area\n- Escalations");
    expect((await db.get("org_roles_seed" as any)).charter).toBe("Seed works on behalf of Ashot.");
    expect((await db.get("docs_both" as any)).content).toContain("Text a person typed into the doc later.");
    expect((await db.get("org_roles_both" as any)).charter).toBe("Row text from the role page.");
    // Settled: a second dry run finds only the conflict.
    expect((await performRepairCharterDocs({ db }, {})).rows.map((r) => r.role)).toEqual(["or-12"]);
  });
});
