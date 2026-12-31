// Done ends a session until one of its owners writes to it: the runner, anyone
// in its owner set, a member of the team that owns it. Everyone else who may
// send into it is refused out loud, so their words are never lost, and a
// program's send never reopens it.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { applyHideTransition } from "./cleanup";
import { hashToken } from "./apiTokens";
import { setup } from "./dispatch.close.testkit";
import { DONE_SEND_REFUSAL, enqueuePendingMessage } from "./pendingMessages";
import { byQueueOrder } from "./lib/sessionQueue";

setDefaultTimeout(60_000);

/** A session `ids.user` runs, finished with Done, with a teammate on the same team. */
async function finished(own: "runner" | "teammate" | "team" = "runner") {
  const s = await setup();
  const mate = await s.t.run(async (ctx) => {
    const now = Date.now();
    const id = await ctx.db.insert("users", { emailVerificationTime: 1, name: "Sam" } as any);
    const team = await ctx.db.insert("teams", { name: "Crew", created_at: now } as any);
    for (const user_id of [s.ids.user, id]) {
      await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: now, visibility: "full" } as any);
    }
    await ctx.db.patch(s.ids.conv, {
      team_id: team, is_private: false, team_visibility: "full",
      ...(own === "teammate" ? { owner_user_id: id } : own === "team" ? { team_owner_team_id: team } : {}),
    } as any);
    if (own === "team") await ctx.db.insert("session_team_owners", { conversation_id: s.ids.conv, team_id: team, created_at: now } as any);
    const doc = await ctx.db.get(s.ids.conv);
    const patch = { inbox_dismissed_at: now };
    await ctx.db.patch(s.ids.conv, patch);
    await applyHideTransition(ctx, doc, patch, { forceKill: true, cause: "web:killSession" });
    return id;
  });
  const conv = () => s.t.run(async (ctx) => (await ctx.db.get(s.ids.conv)) as any);
  const rows = () => s.t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()) as any[]);
  const say = (action: "sendMessage" | "queueMessage", who: any, text = "one more thing") => s.t.withIdentity({ subject: `${who}|test` })
    .mutation(api.dispatch.dispatch, { action, args: action === "sendMessage" ? [s.ids.conv, text, null, "c-1"] : [s.ids.conv, text, "c-1"] });
  expect((await conv()).status).toBe("completed");
  return { ...s, mate, conv, rows, say };
}

for (const own of ["teammate", "team"] as const) {
  test(`${own === "team" ? "a member of the team that owns it" : "its owner, on a session another account runs,"} reopens it by writing`, async () => {
    const s = await finished(own);
    await s.say("sendMessage", s.mate);
    // Reopening it brings back the trigger Done stopped, and it reads so before the message (lib/closedTriggers.ts).
    const queue = (await s.rows()).sort(byQueueOrder);
    expect(queue.map((r) => r.status)).toEqual(["pending", "pending"]);
    expect(queue[0].content).toContain("which stopped its triggers");
    expect(queue[1].content).toContain("one more thing");
    expect((await s.read()).task.status).toBe("scheduled");
    expect(await s.conv()).toMatchObject({ status: "active", has_pending_messages: true });
    expect((await s.conv()).inbox_killed_at).toBeUndefined();
  });
}

test("a teammate who may send but does not own it is refused with the reason, and nothing is queued", async () => {
  const s = await finished();
  for (const action of ["sendMessage", "queueMessage"] as const) {
    await expect(s.say(action, s.mate)).rejects.toThrow(DONE_SEND_REFUSAL);
  }
  await expect(s.t.withIdentity({ subject: `${s.mate}|test` }).mutation(api.pendingMessages.sendSessionMessage, { to: String(s.ids.conv), body: "hello", direct: true }))
    .rejects.toThrow(DONE_SEND_REFUSAL);
  expect(await s.rows()).toEqual([]);
  expect((await s.conv()).status).toBe("completed");
  await s.say("sendMessage", s.ids.user);
  expect((await s.conv()).status).toBe("active");
});

test("the server's own line on an approval, sent for a teammate, is recorded without an error and does not reopen it", async () => {
  const s = await finished();
  await s.t.run(async (ctx) => {
    await enqueuePendingMessage(ctx as any, (await ctx.db.get(s.ids.conv)) as any, s.mate, { content: "The secret is ready.", client_id: "vault-1", human: true, wake_cause: "approval" });
  });
  expect((await s.rows()).map((r) => r.status)).toEqual(["cancelled"]);
  expect((await s.conv()).status).toBe("completed");
});

test("a program's send, an API token with no session behind it, never reopens it", async () => {
  const s = await finished();
  await s.t.run(async (ctx) => {
    await ctx.db.insert("api_tokens", { user_id: s.ids.user, token_hash: await hashToken("script"), name: "script", created_at: Date.now(), last_used_at: Date.now() } as any);
  });
  await expect(s.t.mutation(api.pendingMessages.sendSessionMessage, { to: String(s.ids.conv), body: "nightly", api_token: "script" })).rejects.toThrow(DONE_SEND_REFUSAL);
  expect((await s.conv()).status).toBe("completed");
});
