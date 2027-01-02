// `cast kill --final`, like Done in the app, ends a session no other session can
// bring back: not by a send (--wake included), a restore, a restart, a wake, a
// switch or a move to another machine. A signed-in person reopens it, in the app or
// by pressing Run on a card that holds the restore.
import { expect, setDefaultTimeout, test } from "bun:test";
import { RUN_OPTION, SKIP_OPTION } from "@codecast/shared/contracts/commandRun";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { setup } from "./dispatch.close.testkit";
import { DONE_SEND_REFUSAL } from "./pendingMessages";

setDefaultTimeout(60_000);

async function killed(args: { final?: boolean }) {
  const s = await setup();
  const ids = await s.t.run(async (ctx) => {
    const now = Date.now();
    await ctx.db.insert("api_tokens", { user_id: s.ids.user, token_hash: await hashToken("cli"), name: "cli", created_at: now, last_used_at: now } as any);
    const row = (over: object) => ctx.db.insert("conversations", { user_id: s.ids.user, agent_type: "claude_code", started_at: now, updated_at: now, status: "active", message_count: 3, ...over } as any);
    const sender = await row({ session_id: "s-sender", short_id: "jx7send" });
    const worker = await row({ session_id: "s-worker", short_id: "jx7work", is_subagent: true, parent_conversation_id: s.ids.conv });
    // The sender started it, the one case a plain send used to get through.
    await ctx.db.patch(s.ids.conv, { spawned_by_conversation_id: sender } as any);
    return { sender, worker };
  });
  const cli = { api_token: "cli" };
  const result: any = await s.t.mutation(api.conversations.cliSetSessionVisibility, { ...cli, session: String(s.ids.conv), action: "kill", from_session: "s-sender", ...args });
  const row = (id: any = s.ids.conv) => s.t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const send = (over: object = {}) => s.t.mutation(api.pendingMessages.sendSessionMessage, { ...cli, to: String(s.ids.conv), body: "more work", from: "s-sender", ...over } as any);
  const restore = (over: object = {}) => s.t.mutation(api.conversations.cliSetSessionVisibility, { ...cli, session: String(s.ids.conv), action: "undismiss", ...over });
  const restoreInApp = () => s.send("restoreSession", [String(s.ids.conv)], { [s.ids.conv]: { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_killed_at: null } });
  /** A card the sender asked, holding `argv`. */
  const card = (argv: string[], run: object = {}) => s.t.run(async (ctx) => String(await ctx.db.insert("session_decisions", {
    conversation_id: ids.sender, user_id: s.ids.user, question: "Bring it back?", options: [{ label: RUN_OPTION }, { label: SKIP_OPTION }], status: "pending", created_at: Date.now(),
    run: { argv, state: "waiting", device_id: "mac", at: Date.now(), ...run },
  } as any)));
  return { ...s, ...ids, cli, result, row, send, restore, restoreInApp, card };
}

test("no session brings back one killed with --final, whichever command it tries", async () => {
  const s = await killed({ final: true });
  expect(s.result.final).toBe(true);
  const before = await s.row();
  const session = String(s.ids.conv);
  for (const over of [{}, { wake: false }, { wake: true }, { raw: true, body: "/model opus" }]) await expect(s.send(over)).rejects.toThrow(DONE_SEND_REFUSAL);
  const ended = "was ended for good";
  await expect(s.restore()).rejects.toThrow(ended);
  await expect(s.t.mutation(api.conversations.cliResumeSession, { ...s.cli, session })).rejects.toThrow(ended);
  await expect(s.t.mutation(api.conversations.cliRestartSession, { ...s.cli, session })).rejects.toThrow(ended);
  await expect(s.t.mutation(api.conversations.switchSessionAgent, { ...s.cli, session, model: "opus" })).rejects.toThrow(ended);
  await expect(s.t.mutation(api.conversations.switchSessionAgent, { ...s.cli, conversation_id: s.ids.conv, agent_type: "codex" })).rejects.toThrow(ended);
  await expect(s.t.mutation(api.devices.reparentSessionToDevice, { ...s.cli, session_id: session, device_id: "other" })).rejects.toThrow(ended);
  expect(await s.row()).toEqual(before);
  expect(await s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command !== "kill_session"))).toEqual([]);
  expect((await s.read()).task.status).toBe("completed");
});

test("its workers end for good with it", async () => {
  const s = await killed({ final: true });
  const worker = await s.row(s.worker);
  expect(worker.inbox_done_at).toBe(worker.inbox_killed_at);
  expect(worker.inbox_done_at).toBeGreaterThan(0);
});

test("a signed-in person's restore in the app reopens it, and sends reach it again", async () => {
  const s = await killed({ final: true });
  await s.restoreInApp();
  expect((await s.row()).inbox_killed_at).toBeUndefined();
  await s.send();
  expect((await s.row()).status).toBe("active");
});

test("a plain kill stays wakeable, and --final locks it afterwards", async () => {
  const s = await killed({});
  expect(s.result.final).toBe(false);
  await s.send({ wake: true });
  expect((await s.row()).inbox_killed_at).toBeUndefined();
  const kill = (over: object) => s.t.mutation(api.conversations.cliSetSessionVisibility, { ...s.cli, session: String(s.ids.conv), action: "kill", ...over });
  await kill({});
  const at = (await s.row()).inbox_killed_at;
  expect(((await kill({ final: true })) as any).final).toBe(true);
  expect((await s.row()).inbox_killed_at).toBe(at);
  await expect(s.send({ wake: true })).rejects.toThrow(DONE_SEND_REFUSAL);
});

/** A session killed once, with the kills sent for it since. */
async function killedOnce() {
  const s = await killed({});
  const kills = () => s.t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session" && JSON.parse(c.args).conversation_id === String(s.ids.conv)));
  const kill = () => s.t.mutation(api.conversations.cliSetSessionVisibility, { ...s.cli, session: String(s.ids.conv), action: "kill", final: true });
  expect(await kills()).toHaveLength(1);
  return { ...s, kills, kill };
}

// A machine runs a kill even when its claim request fails, so a kill nobody claimed may have run already.
test("a kill after a wake sends its own stop, whether or not a machine claimed the one before", async () => {
  const s = await killedOnce();
  await s.send({ wake: true });
  expect((await s.row()).inbox_killed_at).toBeUndefined();
  await s.kill();
  expect(await s.kills()).toHaveLength(2);
  // Asked again with nothing in between, it is the same stop.
  await s.kill();
  expect(await s.kills()).toHaveLength(2);
});

test("a repeated kill sends a new stop only once a machine has started on the last one", async () => {
  const s = await killedOnce();
  const [first] = await s.kills();
  await s.kill();
  expect(await s.kills()).toHaveLength(1);
  await s.t.mutation(api.users.claimDaemonCommand, { ...s.cli, command_id: first._id, boot_id: "boot", device_id: "mac" });
  await s.kill();
  expect(await s.kills()).toHaveLength(2);
  await s.kill();
  expect(await s.kills()).toHaveLength(2);
});

test("the app's own stop of a hidden session ends it for good too", async () => {
  const s = await setup();
  await s.as.mutation(api.conversations.killSession, { conversation_id: s.ids.conv, mark_completed: true });
  const { conv } = await s.read();
  expect(conv.inbox_done_at).toBe(conv.inbox_killed_at);
  expect(conv.inbox_done_at).toBeGreaterThan(0);
});

test("a card reopens it only once a signed-in person pressed Run, and only for that restore", async () => {
  const s = await killed({ final: true });
  const session = String(s.ids.conv);
  const ended = "was ended for good";
  const press = (id: string, as: any) => as.mutation(api.sessionDecisions.resolve, { decision_id: id as any, status: "answered", answer_index: 0 });
  const waiting = await s.card(["restore", session]);
  await expect(s.restore({ approved_by: waiting })).rejects.toThrow(ended);
  await expect(s.restore({ approved_by: "made-up" })).rejects.toThrow(ended);
  for (const [argv, state] of [[["restore", "jx7other"], "running"], [["read", session], "running"], [["restore", session], "done"], [["restore", session], "skipped"]] as const) {
    await expect(s.restore({ approved_by: await s.card([...argv], { state }) })).rejects.toThrow(ended);
  }
  await press(waiting, s.as);
  await s.restore({ approved_by: waiting });
  expect((await s.row()).inbox_killed_at).toBeUndefined();
});
