// Pushes settle an org edit against the server's own last tree
// (orgTreeServer), never the held tree, which already shows every open edit
// (eg-6624). The server echoes some edits in its own form, so each case here
// replays the echo as the server writes it, through the store's real push
// path, and checks the edit settles with no "did not reach the server"
// notice, while an edit that never echoes still expires and says so.
// Run: bun test store/__tests__/orgSlice.echoShapes.test.ts
import { describe, expect, it } from "bun:test";
import { create as mutate } from "mutative";
import { createOrgSlice, ORG_INTENT_TTL_MS, ORG_SYNC_REGISTRY, pruneOrgIntents, type OrgSliceData } from "../orgSlice";
import { ORG_FIXTURE } from "../../components/org/orgFixture";
import type { OrgTree } from "../../components/org/orgTypes";

const ROLE = "fixture-role-growth";
const clone = (): OrgTree => JSON.parse(JSON.stringify(ORG_FIXTURE));
const role = (t: OrgTree | null) => t!.roles.find((r) => r._id === ROLE)! as any;

const run = (st: OrgSliceData, name: keyof ReturnType<typeof createOrgSlice>, ...args: any[]): OrgSliceData =>
  mutate(st, (d) => { (createOrgSlice()[name] as any).call(d, ...args); });
const push = (st: OrgSliceData, tree: OrgTree): OrgSliceData =>
  mutate(st, (d) => { d.orgTree = ORG_SYNC_REGISTRY.orgTree.normalize(JSON.parse(JSON.stringify(tree)), d) as OrgTree; });
const expire = (st: OrgSliceData): OrgSliceData => mutate(st, (d) => { pruneOrgIntents(d as any, Date.now() + ORG_INTENT_TTL_MS + 1_000); });
const seeded = (tree: OrgTree = clone()): OrgSliceData =>
  push({ orgTree: null, orgTreeServer: null, orgIntents: [], orgIntentNotice: null } as unknown as OrgSliceData, tree);
const notice = (st: OrgSliceData) => (st as any).orgIntentNotice?.text ?? null;

/** Press, a stale push, the server's echo, then past the TTL: the intent
 *  holds over the stale push, settles on the echo, and nothing is toasted. */
function settlesOnEcho(st: OrgSliceData, stale: OrgTree, echo: OrgTree, shown: (t: OrgTree) => void) {
  st = push(st, stale);
  expect(st.orgIntents).toHaveLength(1);
  shown(st.orgTree!);
  st = push(st, echo);
  expect(st.orgIntents).toHaveLength(0);
  st = expire(st);
  expect(notice(st)).toBeNull();
  return st;
}

describe("a role field edit settles on the server's own form of it", () => {
  it("a cleared limit echoes as no key, in sorted key order", () => {
    const before = clone();
    role(before).caps = { hands_per_day: 3, wakes_per_day: 2 };
    let st = run(seeded(before), "updateOrgRole", ROLE, { caps: { wakes_per_day: 5, hands_per_day: null } });
    const echo = clone();
    role(echo).caps = { wakes_per_day: 5 };
    st = settlesOnEcho(st, before, echo, (t) => expect(role(t).caps).toEqual({ wakes_per_day: 5, hands_per_day: null }));
    expect(role(st.orgTree).caps).toEqual({ wakes_per_day: 5 });
  });

  it("a handle comes back lowercased", () => {
    const st = run(seeded(), "updateOrgRole", ROLE, { handle: "Growth-Lead" });
    const echo = clone();
    role(echo).handle = "growth-lead";
    settlesOnEcho(st, clone(), echo, (t) => expect(role(t).handle).toBe("Growth-Lead"));
  });

  it("a project lead's scope comes back with its keys sorted and the covered plan dropped", () => {
    const st = run(seeded(), "updateOrgRole", ROLE, { scope: { project_ids: ["fixture-project-growth", "p-2"], plan_ids: ["fixture-plan-seo"] } });
    const echo = clone();
    role(echo).scope = { plan_ids: [], project_ids: ["fixture-project-growth", "p-2"] };
    settlesOnEcho(st, clone(), echo, (t) => expect(role(t).scope.project_ids).toContain("p-2"));
  });

  it("an emptied people list comes back as no field", () => {
    const before = clone();
    role(before).reports_user_ids = ["fixture-user-sam"];
    const st = run(seeded(before), "updateOrgRole", ROLE, { reports_user_ids: [] });
    settlesOnEcho(st, before, clone(), (t) => expect(role(t).reports_user_ids).toEqual([]));
  });

  it("an edit the server never echoes still expires, is put back, and says so", () => {
    let st = run(seeded(), "updateOrgRole", ROLE, { charter: "New charter" });
    st = push(st, clone());
    expect(role(st.orgTree).charter).toBe("New charter");
    st = expire(st);
    expect(st.orgIntents).toHaveLength(0);
    expect(role(st.orgTree).charter).toBe(ORG_FIXTURE.roles[0].charter);
    expect(notice(st)).toBe("Updating charter on the role did not reach the server after a minute; put back.");
  });
});

describe("edits the tree cannot show", () => {
  it("a session moved beyond the target's top N settles when it leaves its old place", () => {
    const top = ORG_FIXTURE.people[0].sessions[0];
    const st = run(seeded(), "reparentOrgSession", top._id, { kind: "role", role_id: ROLE });
    // The echo: gone from the person, and past the role's top N.
    const echo = clone();
    echo.people[0].sessions = echo.people[0].sessions.filter((s) => s._id !== top._id);
    settlesOnEcho(st, clone(), echo, (t) => expect(role(t).sessions.some((s: any) => s._id === top._id)).toBe(true));
  });

  it("the line ages out quietly and leaves the slug to the server's read", () => {
    let st = run(seeded(), "setRoleLine", ROLE, "feature");
    st = push(st, clone());
    expect(role(st.orgTree).line_workflow_slug).toBe("feature");
    st = expire(st);
    expect(st.orgIntents).toHaveLength(0);
    expect(notice(st)).toBeNull();
    // No revert wrote an old slug in; the next push shows the server's tree.
    expect(role(st.orgTree).line_workflow_slug).toBe("feature");
    st = push(st, clone());
    expect(role(st.orgTree).line_workflow_slug).toBeUndefined();
  });
});
