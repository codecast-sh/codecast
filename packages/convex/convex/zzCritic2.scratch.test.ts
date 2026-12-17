import { expect, setDefaultTimeout, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, answer, api, read, seed, useVaultTestEnv } from "./secrets.testkit";
import { enqueuePendingMessage } from "./pendingMessages";
import { GIVE_FOR_SESSION } from "@codecast/shared/contracts/secretAccess";
setDefaultTimeout(60_000);
useVaultTestEnv();
const LIVE = "sk_" + "live_51HrestrictedVALUEdoNotLeak4321";
const onlyAna = { team: "none" as const, grants: [] };
const conv = (s: any, user: any, short: string, extra: any = {}) => s.t.run((ctx: any) => ctx.db.insert("conversations", {
  user_id: user, team_id: s.acme, agent_type: "claude_code", session_id: "sess-" + short, short_id: short, title: short,
  started_at: Date.now(), updated_at: Date.now(), message_count: 1, is_private: false, status: "active", project_path: "/repo", ...extra,
}));

test("own workers reporting to a fork of Ben's session hide Ben from the walk", async () => {
  const s = await seed();
  await s.as(s.ana).action(api.secrets.create, { name: "stripe-live", kind: "key", payload: { value: LIVE }, team_id: s.acme, access: onlyAna });
  const benConv = await conv(s, s.ben, "jx7ben1");
  const fork = await conv(s, s.ana, "jx7fork", { forked_from: benConv });
  const control = await read(s.t, ["stripe-live"], { conversation: "jx7fork" });
  console.log("control (no workers):", control.needs_approval ? "ASKS" : control.secrets ? "VALUE" : JSON.stringify(control));
  for (let i = 0; i < 8; i++) {
    const w = await conv(s, s.ana, "jx7w" + i, { parent_conversation_id: fork });
    await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(fork), s.ana, { content: "done " + i, from_conversation_id: w } as any));
  }
  // fresh fork with same shape: new fork so no approval row exists
  const fork2 = await conv(s, s.ana, "jx7fork2", { forked_from: benConv });
  for (let i = 0; i < 8; i++) {
    const w = await conv(s, s.ana, "jx7x" + i, { parent_conversation_id: fork2 });
    await s.t.run(async (ctx: any) => enqueuePendingMessage(ctx, await ctx.db.get(fork2), s.ana, { content: "done " + i, from_conversation_id: w } as any));
  }
  const r = await read(s.t, ["stripe-live"], { conversation: "jx7fork2" });
  console.log("with 8 own workers reporting:", r.needs_approval ? "ASKS" : r.secrets ? "VALUE " + (r.secrets[0].payload.value === LIVE) : JSON.stringify(r));
});
