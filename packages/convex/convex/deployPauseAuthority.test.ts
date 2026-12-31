import { beforeEach, describe, expect, test } from "bun:test";
import { lift as liftPause, pause as pausePause, status as pauseStatus } from "./deployPause";
import { remindCore, rollback } from "./deployRollback";
import { BO, BO_TOKEN, ME, REPO, TEAM, TOKEN, WS, published, takeNow } from "./deployTargets.testkit";

beforeEach(takeNow);

// Production's pause belongs to people (DP17): a role's old grant gives its session nothing, and a pause a role
// recorded before is its person's. Synthetic data only.

describe("a role holds no production pause", () => {
  const as = (token: string) => ({ api_token: token, team_id: TEAM, repository: REPO });

  /** A role session of `user`: the role once held the pause grant. */
  const roleSession = (t: Record<string, any[]>, user: string) => {
    t.org_roles.push({ _id: "role_rc", short_id: "or-1", scope_type: "team", team_id: TEAM, host_user_id: user, name: "Release Captain", handle: "release", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: user }, status: "active", authority: [{ id: "production-pause", kind: "write", label: "Pause", granted_by: user, granted_at: 1 }] });
    t.conversations.push({ _id: "conv_role", session_id: "sess-role", title: "Release", user_id: user, team_id: TEAM, standing_role_id: "role_rc", org_role_id: "role_rc" });
    return { from_session: "sess-role" };
  };

  test("a role's production-pause grant gives its session nothing: a member is refused, an admin acts as themselves", async () => {
    const { t, ctx } = await published();
    const from = roleSession(t, ME);
    await expect((pausePause as any)._handler(ctx, { ...as(TOKEN), ...from, reason: "errors spiking" })).rejects.toThrow(/held by/);
    await expect((rollback as any)._handler(ctx, { ...as(TOKEN), ...from, reason: "errors spiking" })).rejects.toThrow(/held by/);
    t.team_memberships[0].role = "admin";
    expect(await (pausePause as any)._handler(ctx, { ...as(TOKEN), ...from, reason: "errors spiking" })).toMatchObject({ by: "Ana" });
    expect(t.deploy_pauses[0].by).toEqual({ kind: "person", name: "Ana", user_id: ME });
  });

  test("a pause a role recorded before is its person's: they alone lift it, named as themselves, and they are reminded", async () => {
    const { t, ctx } = await published();
    t.team_memberships[0].role = "admin";
    t.team_memberships[1].production_pause = true;
    const from = roleSession(t, BO);
    t.pending_messages = [];
    t.notifications = [];
    const wednesday = Date.parse("2026-11-25T18:00:00Z");
    t.teams[0].timezone = "America/Los_Angeles";
    t.deploy_pauses.push({ _id: "pause_old", workspace: WS, team_id: TEAM, repository: REPO, by: { kind: "role", name: "Release Captain", user_id: ME, role_id: "role_rc" }, reason: "work goes out in batches", created_at: wednesday - 5 * 3_600_000 });
    expect((await (pauseStatus as any)._handler(ctx, as(TOKEN))).paused).toMatchObject({ by: "Ana", lifts: "Ana lifts it." });
    expect(await remindCore(ctx, wednesday)).toBe(1);
    expect(t.notifications.map((n) => [n.type, n.recipient_user_id])).toEqual([["production_paused", ME]]);
    expect(t.pending_messages).toEqual([]);
    // Bo holds the pause permission, and speaks from the role's own session: still not his to lift.
    await expect((liftPause as any)._handler(ctx, { ...as(BO_TOKEN), ...from })).rejects.toThrow(/only they can lift it/);
    expect(await (liftPause as any)._handler(ctx, as(TOKEN))).toEqual({ lifted: true, repository: REPO });
  });
});
