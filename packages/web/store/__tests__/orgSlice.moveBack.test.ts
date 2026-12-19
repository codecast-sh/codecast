// Move back after a failover (convex roleFailover.ts): the owner's line
// leaves the role page in the same tick as the press, survives a stale
// org.tree push, settles on the echo, and comes back if the server refuses.
// Run: bun test store/__tests__/orgSlice.moveBack.test.ts
import { describe, expect, it } from "bun:test";
import { create as mutate } from "mutative";
import { createOrgSlice, dropRejectedOrgIntent, mergeOrgTree, ORG_INTENT_TTL_MS, ORG_SYNC_REGISTRY, pruneOrgIntents, revertOrgIntent, orgIntentNoticeText, type OrgSliceData } from "../orgSlice";
import { ORG_FIXTURE } from "../../components/org/orgFixture";
import type { OrgTree } from "../../components/org/orgTypes";
import type { RoleFailover } from "@codecast/shared/contracts/roleFailover";

const ROLE = "fixture-role-growth";
const FAILOVER: RoleFailover = { at: 1000, reason: "offline", owner_user_id: "fixture-user-me", from: { device_id: "mac", label: "Jason's MacBook", user_id: "u-jason" }, to: { device_id: "cloud-1", label: "cloud-1", user_id: "fixture-user-me" }, cross_user: true };
const withFailover = (): OrgTree => {
  const t: OrgTree = JSON.parse(JSON.stringify(ORG_FIXTURE));
  t.roles.find((r) => r._id === ROLE)!.failover = JSON.parse(JSON.stringify(FAILOVER));
  return t;
};
const run = (data: OrgSliceData, ...args: any[]): OrgSliceData => runAs("moveOrgRoleBack", data, ...args);
const runAs = (name: "moveOrgRoleBack" | "keepOrgRoleHere", data: OrgSliceData, ...args: any[]): OrgSliceData => {
  const slice = createOrgSlice();
  return mutate(data, (draft) => { (slice[name] as any).call(draft, ...args); });
};
const roleOf = (t: OrgTree | null) => t!.roles.find((r) => r._id === ROLE)!;

describe("move back", () => {
  it("clears the line at once, holds over a stale push, and settles on the echo", () => {
    const st = run({ orgTree: withFailover(), orgIntents: [] }, ROLE);
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    expect(st.orgIntents).toHaveLength(1);
    const stale = mergeOrgTree(withFailover(), st.orgIntents);
    expect(roleOf(stale.tree).failover).toBeUndefined();
    expect(stale.intents).toHaveLength(1);
    const echo: OrgTree = JSON.parse(JSON.stringify(ORG_FIXTURE));
    const settled = mergeOrgTree(echo, st.orgIntents);
    expect(settled.intents).toHaveLength(0);
    expect(settled.tree).toBe(echo);
  });

  it("a refusal puts the line back and says so", () => {
    const st = run({ orgTree: withFailover(), orgIntents: [] }, ROLE);
    const reverted: string[] = [];
    const notices = dropRejectedOrgIntent({ orgIntents: st.orgIntents, dropOrgIntent: () => {}, revertOrgIntent: (id) => reverted.push(id) }, "moveOrgRoleBack", [ROLE]);
    expect(reverted).toEqual([st.orgIntents[0].id]);
    expect(notices[0]).toBe(orgIntentNoticeText(st.orgIntents[0], "refused"));
    const back = mutate(st, (d) => { revertOrgIntent(d as any, d.orgIntents[0] as any); });
    expect(roleOf(back.orgTree).failover).toEqual(FAILOVER);
  });

  it("does nothing for a role with no move to undo", () => {
    const st = run({ orgTree: JSON.parse(JSON.stringify(ORG_FIXTURE)), orgIntents: [] }, ROLE);
    expect(st.orgIntents).toHaveLength(0);
  });
});

describe("keep here", () => {
  it("clears the line at once, and only its own refusal puts it back", () => {
    const st = runAs("keepOrgRoleHere", { orgTree: withFailover(), orgIntents: [] }, ROLE);
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    const store = (reverted: string[]) => ({ orgIntents: st.orgIntents, dropOrgIntent: () => {}, revertOrgIntent: (id: string) => reverted.push(id) });
    const other: string[] = [];
    dropRejectedOrgIntent(store(other), "moveOrgRoleBack", [ROLE]);
    expect(other).toEqual([]);
    const own: string[] = [];
    const notices = dropRejectedOrgIntent(store(own), "keepOrgRoleHere", [ROLE]);
    expect(own).toEqual([st.orgIntents[0].id]);
    expect(notices[0]).toBe("Keeping @" + roleOf(withFailover()).handle + " on cloud-1 was refused.");
  });
});

// eg-6624 (Dec 2026): a second Keep here on a line the server had already
// cleared was refused, and the refusal put the line back from the copy the
// press saved, so it invited another press. A refusal or expiry restores the
// line only while the server's own last tree still holds that move.
describe("a refused or expired settle", () => {
  const pressed = (serverHolds: boolean) => {
    const st = runAs("keepOrgRoleHere", { orgTree: withFailover(), orgIntents: [] }, ROLE);
    const server = serverHolds ? withFailover() : JSON.parse(JSON.stringify(ORG_FIXTURE));
    return { ...st, orgTreeServer: server } as OrgSliceData & { orgTreeServer: OrgTree };
  };
  const refuse = (st: OrgSliceData) => mutate(st, (d) => { (createOrgSlice().revertOrgIntent as any).call(d, d.orgIntents[0].id); });

  it("never brings back a line the server no longer holds", () => {
    const st = pressed(false);
    expect(st.orgIntents).toHaveLength(1);
    expect(roleOf(refuse(st).orgTree).failover).toBeUndefined();
    const expired = mutate(st, (d) => { pruneOrgIntents(d as any, Date.now() + ORG_INTENT_TTL_MS); });
    expect(roleOf(expired.orgTree).failover).toBeUndefined();
  });

  it("brings the line back while the server still holds the move", () => {
    expect(roleOf(refuse(pressed(true)).orgTree).failover).toEqual(FAILOVER);
  });
});

// eg-6624's order (Dec 2026): Keep here pressed at 21:16:05 was accepted, and
// the line was back on screen before the second press at 21:16:08. While the
// dispatch was in flight the role's agent kept working, so org.tree (which
// re-runs on every session write) and org.roles pushed trees computed before
// the commit. Each push settled the open intents against the held tree, which
// already showed the press, so the first stale push dropped the intent and
// painted the line back. A push settles an intent only when the server's own
// tree agrees.
describe("an accepted settle with stale pushes in flight", () => {
  const push = (st: OrgSliceData, payload: unknown) => mutate(st, (d) => { d.orgTree = ORG_SYNC_REGISTRY.orgTree.normalize(payload, d) as OrgTree; });
  const rolesOnly = (t: OrgTree) => ({ ...JSON.parse(JSON.stringify(t)), roles_only: true, generated_at: 1 });

  it("keeps the line gone from the press through the echo and past the intent's expiry", () => {
    let st = push({ orgTree: null, orgTreeServer: null, orgIntents: [] } as unknown as OrgSliceData, withFailover());
    st = runAs("keepOrgRoleHere", st, ROLE);
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    st = push(st, withFailover());
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    st = push(st, rolesOnly(withFailover()));
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    expect(st.orgIntents).toHaveLength(1);
    st = push(st, JSON.parse(JSON.stringify(ORG_FIXTURE)));
    expect(roleOf(st.orgTree).failover).toBeUndefined();
    expect(st.orgIntents).toHaveLength(0);
    st = mutate(st, (d) => { pruneOrgIntents(d as any, Date.now() + 70_000); });
    expect(roleOf(st.orgTree).failover).toBeUndefined();
  });
});
