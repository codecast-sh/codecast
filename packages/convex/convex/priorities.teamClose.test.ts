// A Close of a team-owned session is the closer's own (session_viewer_triage):
// their priorities list it closed, a teammate's still lists it open.
// Run: cd packages/convex && bun test convex/priorities.teamClose.test.ts
import { expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { ADA, BEA, NOW, pri, world } from "./prioritySessions.testkit";

setDefaultTimeout(60_000);

async function teamWorld() {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.adaConv, { team_owner_team_id: w.acme, updated_at: NOW - 3_600_000 });
    await ctx.db.insert("session_team_owners", { conversation_id: w.adaConv, team_id: w.acme, added_by: w.ada, added_at: NOW });
  });
  const close = (user: any) => w.t.withIdentity({ subject: `${user}|s` }).mutation((api as any).dispatch.dispatch, {
    action: "closeSession", args: [String(w.adaConv)], patches: { conversations: { [w.adaConv]: { inbox_dismissed_at: NOW, inbox_closed_at: NOW } } }, result: { aside: [] },
  });
  const listed = async (token: string) => {
    const out = await w.t.query(pri.cliList, { api_token: token, all: true });
    return out.priorities.find((p: any) => p.short_id === "pri-1")?.items.find((i: any) => i.short_id === "jx7ada1");
  };
  return { ...w, close, listed };
}

test("the closer's list reads their own Close of a team session, and a teammate's does not", async () => {
  const w = await teamWorld();
  expect((await w.listed(ADA)).state).not.toBe("done");
  await w.close(w.ada);
  // The close lives on Ada's triage row; the shared conversation is not stamped.
  expect((await w.t.run((ctx: any) => ctx.db.query("session_viewer_triage").collect())).map((r: any) => [r.user_id, r.inbox_dismissed_at])).toEqual([[w.ada, NOW]]);
  expect((await w.t.run((ctx: any) => ctx.db.get(w.adaConv))).inbox_dismissed_at).toBeUndefined();
  expect(await w.listed(ADA)).toMatchObject({ state: "done", session_state: "killed" });
  expect((await w.listed(BEA)).state).not.toBe("done");
});
