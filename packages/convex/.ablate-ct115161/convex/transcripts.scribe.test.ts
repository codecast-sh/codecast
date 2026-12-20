// One Scribe per call: inviteScribe claims the call's slot atomically, only
// the claimer seats the agent (addRoute with role "scribe"), a claim whose
// agent never lands stops holding the slot, and anyone in the call may show
// Scribe out.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import { dmRoomKey, HUDDLE_REBRIEF_EVERY, HUDDLE_REPLY_NOTE, HUDDLE_WORK_NOTE } from "@codecast/shared/contracts";
import { SCRIBE_CLAIM_TTL_MS, SCRIBE_REMINDER, scribeStatus, SCRIBE_ENDED, scribeChunkHeader } from "@codecast/shared/contracts/scribePrompt";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { internal } from "./_generated/api";
import { endTranscript } from "./transcripts";

setDefaultTimeout(60_000);

const api = anyApi as any;

const backends: any[] = [];
afterEach(async () => {
  setSystemTime();
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function seed() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "x", features: { calls: true } } as any);
    const other = await ctx.db.insert("teams", { name: "O", created_at: now, invite_code: "y", features: { calls: true } } as any);
    const ana = await ctx.db.insert("users", { name: "Ana" } as any);
    const ben = await ctx.db.insert("users", { name: "Ben" } as any);
    const cat = await ctx.db.insert("users", { name: "Cat" } as any);
    for (const u of [ana, ben]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: now } as any);
    await ctx.db.insert("team_memberships", { user_id: cat, team_id: other, role: "member", joined_at: now } as any);
    const room = dmRoomKey(String(ana), String(ben));
    for (const [u, name] of [[ana, "Ana"], [ben, "Ben"]] as const) {
      await ctx.db.insert("call_members", { room_key: room, team_id: team, user_id: u, user_name: name, joined_at: now, last_seen: now, muted: false, camera: false, sharing: false } as any);
    }
    const call = await ctx.db.insert("transcripts", {
      room_key: room, team_id: team, started_by: ana, status: "live", started_at: now, routes: [], last_seq: 0, short_id: "cl-9",
    } as any);
    const session = (user_id: any, sid: string) =>
      ctx.db.insert("conversations", {
        user_id, team_id: team, is_private: false, git_root: "/repo", agent_type: "claude_code", session_id: sid,
        started_at: now, updated_at: now, message_count: 0, status: "active",
      } as any);
    return { team, ana, ben, cat, room, call, anaAgent: await session(ana, "scribe-ana"), benAgent: await session(ben, "scribe-ben") };
  });
  const as = (u: string) => t.withIdentity({ subject: `${u}|test` });
  const call = () => t.run(async (ctx: any) => await ctx.db.get(ids.call));
  const feeds = () => t.run(async (ctx: any) => await ctx.db.query("call_agent_feeds").collect());
  const seat = (u: string, conversation: string, claim: number) =>
    as(u).mutation(api.transcripts.addRoute, {
      transcript_id: ids.call, kind: "session", target: conversation, mode: "live", face: false, role: "scribe", claim,
    });
  return { t, ...ids, as, call, feeds, seat };
}

test("two people inviting at once yield one claim and one Scribe", async () => {
  const { ana, ben, room, anaAgent, as, call, feeds, seat } = await seed();
  const answers = await Promise.all([
    as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room }),
    as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room }),
  ]);
  const won = answers.filter((a: any) => a.claimed);
  expect(won).toHaveLength(1);
  expect(answers.find((a: any) => !a.claimed)).toEqual({ claimed: false, existing: "joining" });

  const winner = answers[0].claimed ? ana : ben;
  await seat(String(winner), String(anaAgent), won[0].claim_id);
  const after = await call();
  expect(after.scribe_claim).toBeUndefined();
  expect(after.routes).toEqual([
    expect.objectContaining({ kind: "session", target: String(anaAgent), mode: "live", face: false, role: "scribe" }),
  ]);
  const rows = await feeds();
  expect(rows).toHaveLength(1);
  expect(rows[0].face).toBe(false);

  // A third invite finds Scribe listening and claims nothing.
  expect(await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room })).toEqual({ claimed: false, existing: "listening" });
  const live = await as(String(ben)).query(api.transcripts.getLive, { room_key: room });
  expect(live.routes[0].role).toBe("scribe");
  expect(live.scribe_claim).toBeNull();
});

test("only the claim's holder seats Scribe", async () => {
  const { ana, ben, room, benAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await expect(seat(String(ben), String(benAgent), claim.claim_id)).rejects.toThrow(/no longer holds/);
  await expect(seat(String(ana), String(benAgent), claim.claim_id + 1)).rejects.toThrow(/no longer holds/);
  expect((await call()).routes).toEqual([]);
});

test("a claim whose agent never landed expires, and a later invite takes the slot", async () => {
  const { ana, ben, room, anaAgent, benAgent, as, seat, call } = await seed();
  // Freeze the clock, so the claim is stamped at `start` and not a busy host's few ms later.
  const start = Date.now();
  setSystemTime(start);
  const first = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  setSystemTime(start + SCRIBE_CLAIM_TTL_MS - 1);
  expect(await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room })).toEqual({ claimed: false, existing: "joining" });

  setSystemTime(start + SCRIBE_CLAIM_TTL_MS + 1);
  const second = await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  expect(second.claimed).toBe(true);
  // The first inviter's agent landing late cannot take the slot back.
  await expect(seat(String(ana), String(anaAgent), first.claim_id)).rejects.toThrow(/no longer holds/);
  await seat(String(ben), String(benAgent), second.claim_id);
  expect((await call()).routes.map((r: any) => r.target)).toEqual([String(benAgent)]);
});

test("giving back a failed claim frees the slot without touching someone else's", async () => {
  const { ana, ben, room, as, call } = await seed();
  const start = Date.now();
  const mine = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await as(String(ana)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, give_back: mine.claim_id });
  expect((await call()).scribe_claim).toBeUndefined();

  const bens = await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  setSystemTime(start + 5);
  await as(String(ana)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, give_back: mine.claim_id });
  expect((await call()).scribe_claim?.at).toBe(bens.claim_id);
});

test("anyone in the call removes Scribe: its route and feed go, and the removal is on record", async () => {
  const { ana, ben, room, anaAgent, as, seat, call, feeds } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  expect(await feeds()).toHaveLength(1);

  await as(String(ben)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, target: String(anaAgent) });
  const after = await call();
  expect(after.routes).toEqual([]);
  expect(after.scribe_claim).toEqual({ by: ben, at: expect.any(Number), removed: true });
  expect(await feeds()).toEqual([]);
  // Every client reads it as gone, and the removal as such.
  const live = await as(String(ana)).query(api.transcripts.getLive, { room_key: room });
  expect(live.scribe_claim).toEqual({ by: String(ben), at: after.scribe_claim.at, removed: true });
  expect(scribeStatus(live, Date.now())).toBe("absent");
});

test("a removal names the Scribe it saw: a replay after a new invite leaves the new Scribe alone", async () => {
  const { ana, ben, room, anaAgent, benAgent, as, seat, call } = await seed();
  // Every press lands in the same millisecond: claims stay distinct anyway.
  setSystemTime(Date.now());
  const first = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), first.claim_id);
  const remove = (which: Record<string, unknown>) => as(String(ben)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, ...which });
  await remove({ target: String(anaAgent) });
  const second = await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  // A joining Scribe is named by its claim; a replay of the first press does not touch it.
  await remove({ target: String(anaAgent) });
  await remove({ claim: first.claim_id });
  expect((await call()).scribe_claim).toEqual({ by: ben, at: second.claim_id });
  await seat(String(ben), String(benAgent), second.claim_id);
  await remove({ target: String(anaAgent) });
  expect((await call()).routes).toEqual([expect.objectContaining({ target: String(benAgent), role: "scribe" })]);
  // Naming nothing removes nothing.
  await expect(remove({})).rejects.toThrow(/which Scribe/);
});

test("a joining Scribe is shown out by the claim it holds", async () => {
  const { ana, ben, room, anaAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await as(String(ben)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, claim: claim.claim_id });
  expect((await call()).scribe_claim).toEqual({ by: ben, at: expect.any(Number), removed: true });
  await expect(seat(String(ana), String(anaAgent), claim.claim_id)).rejects.toThrow(/no longer holds/);
});

test("putting Scribe out through its route is a removal on record, as Remove is", async () => {
  const { t, ana, ben, room, anaAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  await as(String(ben)).mutation(api.transcripts.removeRoute, { transcript_id: (await call())._id, kind: "session", target: String(anaAgent) });
  expect((await call()).scribe_claim).toEqual({ by: ben, at: expect.any(Number), removed: true });
  expect(await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).toEqual({ claimed: false, existing: "removed" });
  // Its session killed: the dead route goes the same way, on the seater's name.
  const again = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), again.claim_id);
  await t.mutation(internal.transcripts.dropDeadRoute, { transcript_id: (await call())._id, target: String(anaAgent) });
  expect((await call()).scribe_claim).toEqual({ by: ana, at: expect.any(Number), removed: true });
});

test("after a removal, automatic invites are refused for the call; a person's invite brings Scribe back", async () => {
  const { ana, ben, room, anaAgent, benAgent, as, seat, call } = await seed();
  const first = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true });
  expect(first.claimed).toBe(true);
  await seat(String(ana), String(anaAgent), first.claim_id);
  await as(String(ben)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, target: String(anaAgent) });

  // Ana reloads, or Ben joins late with the setting on: both refused.
  expect(await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).toEqual({ claimed: false, existing: "removed" });
  expect(await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).toEqual({ claimed: false, existing: "removed" });
  // Even past the claim's lifetime.
  setSystemTime(Date.now() + SCRIBE_CLAIM_TTL_MS + 1000);
  expect((await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).claimed).toBe(false);
  // The old claim's agent cannot sit in the removed slot.
  await expect(seat(String(ana), String(anaAgent), first.claim_id)).rejects.toThrow(/no longer holds/);

  // A press: the removal clears and Scribe joins.
  const manual = await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  expect(manual.claimed).toBe(true);
  expect((await call()).scribe_claim).toEqual({ by: ben, at: manual.claim_id });
  await seat(String(ben), String(benAgent), manual.claim_id);
  expect((await call()).routes).toEqual([expect.objectContaining({ target: String(benAgent), role: "scribe" })]);
});

test("an automatic invite with nobody having removed Scribe claims as usual", async () => {
  const { ana, room, as } = await seed();
  expect((await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).claimed).toBe(true);
});

test("someone outside the call can neither invite nor remove Scribe", async () => {
  const { ana, cat, room, anaAgent, as, call } = await seed();
  await expect(as(String(cat)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room })).rejects.toThrow(/Not in this huddle/);
  await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await expect(as(String(cat)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, target: String(anaAgent) })).rejects.toThrow(/Not in this huddle/);
  expect((await call()).scribe_claim).toBeDefined();
});

test("Scribe's chunks carry its own header, on the first chunk and on a rebrief", async () => {
  const { t, ana, room, anaAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  const call0 = (await call())._id;
  const say = (seq: number) =>
    t.run(async (ctx: any) => {
      await ctx.db.insert("transcript_segments", { transcript_id: call0, seq, speaker_id: String(ana), speaker_name: "Ana", text: `point ${seq}`, t0: seq, t1: seq + 1 } as any);
      await ctx.db.patch(call0, { last_seq: seq });
    });
  const deliver = () => t.action(internal.transcripts.deliverRoutes, { transcript_id: call0, include_after_routes: true });
  const lastBody = async () =>
    t.run(async (ctx: any) => {
      const rows = await ctx.db.query("pending_messages").collect();
      return rows.filter((r: any) => String(r.conversation_id) === String(anaAgent)).at(-1)?.content as string;
    });
  const scribeOnly = (body: string) => {
    expect(body).toContain("Huddle transcript (live).");
    expect(body).toContain(SCRIBE_REMINDER);
    expect(body).not.toContain(HUDDLE_WORK_NOTE);
    expect(body).not.toContain(HUDDLE_REPLY_NOTE);
    expect(body).not.toContain("cast publish");
  };

  await say(1);
  await deliver();
  scribeOnly(await lastBody());

  // The chunk a rebrief falls on.
  await t.run(async (ctx: any) => {
    const c = await ctx.db.get(call0);
    await ctx.db.patch(call0, { routes: c.routes.map((r: any) => ({ ...r, briefed_chunks: HUDDLE_REBRIEF_EVERY })) });
  });
  await say(2);
  await deliver();
  const rebrief = await lastBody();
  expect(rebrief).toContain("point 2");
  scribeOnly(rebrief);
});

async function scribeAtStop() {
  const { t, ana, room, anaAgent, benAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  const call0 = (await call())._id;
  // Another agent fed the room: the end is Scribe's alone.
  await t.run(async (ctx: any) => {
    const c = await ctx.db.get(call0);
    await ctx.db.patch(call0, { routes: [...c.routes, { kind: "session", target: String(benAgent), mode: "live", sent_seq: 0, added_by: ana }] });
  });
  const say = (seq: number) =>
    t.run(async (ctx: any) => {
      await ctx.db.insert("transcript_segments", { transcript_id: call0, seq, speaker_id: String(ana), speaker_name: "Ana", text: `point ${seq}`, t0: seq, t1: seq + 1 } as any);
      await ctx.db.patch(call0, { last_seq: seq });
    });
  // Everything said so far has reached every route, as a live flush leaves it.
  const caughtUp = (seq: number) =>
    t.run(async (ctx: any) => {
      const c = await ctx.db.get(call0);
      await ctx.db.patch(call0, { routes: c.routes.map((r: any) => ({ ...r, sent_seq: seq })) });
    });
  // What the call's stop schedules (endTranscript).
  const stop = () => t.action(internal.transcripts.deliverRoutes, { transcript_id: call0, include_after_routes: true, ended: true });
  // A forced flush: the after routes ship too, but the call goes on.
  const forced = () => t.action(internal.transcripts.deliverRoutes, { transcript_id: call0, include_after_routes: true });
  // A live flush that read the same words as the stop and queued them first.
  const racingFlush = (seq: number) =>
    t.mutation(internal.transcripts.deliverToSession, { as_user: ana, to: String(anaAgent), body: `racing flush\n\npoint ${seq}`, client_id: `${call0}:${anaAgent}:${seq}` });
  const bodies = (to: any) =>
    t.run(async (ctx: any) =>
      (await ctx.db.query("pending_messages").collect()).filter((r: any) => String(r.conversation_id) === String(to)).map((r: any) => r.content as string),
    );
  return { say, caughtUp, stop, forced, racingFlush, scribe: () => bodies(anaAgent), other: () => bodies(benAgent) };
}

test("at the stop, Scribe's last words and the end arrive in one message", async () => {
  const { say, stop, scribe, other } = await scribeAtStop();
  await say(1);
  await stop();
  const got = await scribe();
  expect(got).toHaveLength(1);
  expect(got[0]).toContain("point 1");
  expect(got[0]).toContain(SCRIBE_ENDED);
  // The other agent gets the words, and nothing about a final pass.
  const theirs = await other();
  expect(theirs).toHaveLength(1);
  expect(theirs[0]).toContain("point 1");
  expect(theirs[0]).not.toContain(SCRIBE_ENDED);
});

test("at the stop with nothing left unsent, the end still reaches Scribe, once", async () => {
  const { say, caughtUp, stop, scribe, other } = await scribeAtStop();
  await say(1);
  await caughtUp(1);
  await stop();
  const got = await scribe();
  expect(got).toHaveLength(1);
  expect(got[0]).toContain(SCRIBE_ENDED);
  expect(got[0]).not.toContain("point 1");
  // A route with nothing new gets nothing at the end.
  expect(await other()).toHaveLength(0);
  // The stop's retry (a failed route elsewhere) does not send the end twice.
  await stop();
  expect(await scribe()).toHaveLength(1);
});

test("a forced flush mid-call never tells Scribe the call ended", async () => {
  const { say, caughtUp, forced, scribe } = await scribeAtStop();
  await say(1);
  await forced();
  const got = await scribe();
  expect(got).toHaveLength(1);
  expect(got[0]).toContain("point 1");
  expect(got[0]).not.toContain(SCRIBE_ENDED);
  // Nothing new: nothing at all.
  await caughtUp(1);
  await forced();
  expect(await scribe()).toHaveLength(1);
});

test("a flush racing the stop with the same words: the words arrive once, and the end still does", async () => {
  const { say, stop, racingFlush, scribe } = await scribeAtStop();
  await say(1);
  await racingFlush(1);
  await stop();
  const got = await scribe();
  expect(got.filter((b) => b.includes("point 1"))).toHaveLength(1);
  expect(got).toHaveLength(2);
  expect(got[1]).toContain(SCRIBE_ENDED);
  expect(got[1]).not.toContain("point 1");
});

test("ordinary flushes never tell Scribe the call ended", async () => {
  expect(scribeChunkHeader({ name: "Scribe", lane: "context", held: false, full: true })).not.toContain(SCRIBE_ENDED);
  expect(scribeChunkHeader({ name: "Scribe", lane: "context", held: false, full: false, ended: true })).toContain(SCRIBE_ENDED);
});

// Scribe works for the board, not the inbox: the end of the call reaches it,
// the turn answering it settles, and one fold stashes it unless that turn
// went wrong. The fold runs a beat after the settle, so the test runs it.
async function scribeAfterTheEnd() {
  const { t, ana, room, anaAgent, as, seat, call } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  const callId = (await call())._id;
  await t.run(async (ctx: any) => {
    await ctx.db.insert("managed_sessions", {
      session_id: "scribe-ana", conversation_id: anaAgent, user_id: ana, pid: 1, started_at: Date.now(), last_heartbeat: Date.now(),
      agent_status: "idle", agent_status_updated_at: Date.now(),
    } as any);
    await endTranscript(ctx, await ctx.db.get(callId));
  });
  const end = () => t.action(internal.transcripts.deliverRoutes, { transcript_id: callId, include_after_routes: true, ended: true });
  await end();
  // The daemon hands the end to the agent, which starts its final pass.
  await t.run(async (ctx: any) => {
    for (const r of await ctx.db.query("pending_messages").collect()) await ctx.db.patch(r._id, { status: "delivered" });
    await ctx.db.patch(anaAgent, { has_pending_messages: false });
  });
  let ts = Date.now();
  const status = (agent_status: string) =>
    as(String(ana)).mutation(api.managedSessions.updateAgentStatus, { conversation_id: anaAgent, agent_status, client_ts: ++ts });
  const folds = () => t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("foldScribe") && f.state.kind === "pending").length);
  const fold = () => t.mutation(internal.callChat.foldScribe, { conversation_id: anaAgent });
  const scribe = () => t.run(async (ctx: any) => await ctx.db.get(anaAgent));
  await status("working");
  // As the web composer sends it: a person typed this. A beat after the end.
  const write = (body: string) => {
    setSystemTime(new Date(Date.now() + 1_000));
    return as(String(ana)).mutation(api.pendingMessages.sendMessageToSession, { conversation_id: anaAgent, content: body, human: true });
  };
  return { status, folds, fold, scribe, end, write };
}

test("the end of the call leaves Scribe one fold owed; a clean final pass pays it and a later turn never re-stashes", async () => {
  const { status, folds, fold, scribe } = await scribeAfterTheEnd();
  await status("idle");
  expect(await folds()).toBe(1);
  expect(await fold()).toEqual({ folded: true });
  expect((await scribe()).inbox_stashed_at).toBeNumber();
  // The person brings it back and asks it something: that turn stays with them.
  await status("working");
  await status("idle");
  expect(await folds()).toBe(1);
  expect(await fold()).toEqual({ folded: false, reason: "not_owed" });
});

test("a stop retried after the fold was paid does not owe a second one", async () => {
  const { status, fold, scribe, end } = await scribeAfterTheEnd();
  await status("stopped");
  expect(await fold()).toEqual({ folded: false, reason: "errored" });
  // Another route failed, so the stop runs again: the end is already queued.
  await end();
  await status("working");
  await status("idle");
  expect(await fold()).toEqual({ folded: false, reason: "not_owed" });
  expect((await scribe()).inbox_stashed_at).toBeUndefined();
});

test("a person who writes to Scribe during its final pass keeps the thread", async () => {
  const { status, fold, scribe, write } = await scribeAfterTheEnd();
  await write("also list the action items");
  await status("idle");
  expect(await fold()).toEqual({ folded: false, reason: "person_engaged" });
  expect((await scribe()).inbox_stashed_at).toBeUndefined();
});

test("a Scribe whose final pass stopped on an error stays in the inbox", async () => {
  const { status, fold, scribe } = await scribeAfterTheEnd();
  await status("stopped");
  expect(await fold()).toEqual({ folded: false, reason: "errored" });
  expect((await scribe()).inbox_stashed_at).toBeUndefined();
});

test("Scribe never gets a face", async () => {
  const { ana, room, anaAgent, as, call, feeds } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  // Seated without the face flag: still faceless.
  await as(String(ana)).mutation(api.transcripts.addRoute, {
    transcript_id: (await call())._id, kind: "session", target: String(anaAgent), mode: "live", role: "scribe", claim: claim.claim_id,
  });
  expect((await feeds())[0].face).toBe(false);
  await expect(
    as(String(ana)).mutation(api.transcripts.setAgentFace, { transcript_id: (await call())._id, target: String(anaAgent), face: true }),
  ).rejects.toThrow(/Scribe has no face/);
  expect((await feeds())[0].face).toBe(false);
});

test("a retried seat that already landed succeeds and changes nothing", async () => {
  const { ana, room, anaAgent, as, seat, call, feeds } = await seed();
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  // The answer was lost and the outbox sends the same seat again: the claim is gone, the seat is done.
  await expect(seat(String(ana), String(anaAgent), claim.claim_id)).resolves.toBeNull();
  expect((await call()).routes).toEqual([expect.objectContaining({ target: String(anaAgent), role: "scribe" })]);
  expect(await feeds()).toHaveLength(1);
});

test("the claimer asking again gets its own claim back; anyone else still finds it joining", async () => {
  const { ana, ben, room, anaAgent, as, seat } = await seed();
  const first = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true });
  expect(first.claimed).toBe(true);
  // A replay of the same invite (lost answer, outbox after a reload).
  const replay = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true });
  expect(replay).toEqual({ claimed: true, claim_id: first.claim_id, transcript_id: first.transcript_id });
  expect(await as(String(ben)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room })).toEqual({ claimed: false, existing: "joining" });
  // The flow carries on with the claim it got back.
  await seat(String(ana), String(anaAgent), replay.claim_id);
  // Past the claim's life, or after a removal, it is no longer the claimer's to replay.
  await as(String(ben)).mutation(api.transcriptsScribe.removeScribe, { room_key: room, target: String(anaAgent) });
  expect(await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room, auto: true })).toEqual({ claimed: false, existing: "removed" });
});

test("an expired claim is not the claimer's to replay: a new invite claims afresh", async () => {
  const { ana, room, as } = await seed();
  const first = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  setSystemTime(Date.now() + SCRIBE_CLAIM_TTL_MS + 1000);
  const again = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  expect(again.claimed).toBe(true);
  expect(again.claim_id).not.toBe(first.claim_id);
});

test("the live call says whether it is one person's own: a solo room is, a room of two is not", async () => {
  const { t, ana, team, room, as } = await seed();
  expect((await as(String(ana)).query(api.transcripts.getLive, { room_key: room })).personal).toBe(false);
  const solo = dmRoomKey(String(ana));
  await t.run(async (ctx: any) => {
    const now = Date.now();
    await ctx.db.insert("call_members", { room_key: solo, team_id: team, user_id: ana, user_name: "Ana", joined_at: now, last_seen: now, muted: false, camera: false, sharing: false } as any);
    await ctx.db.insert("transcripts", { room_key: solo, team_id: team, started_by: ana, status: "live", started_at: now, routes: [], last_seq: 0 } as any);
  });
  const live = await as(String(ana)).query(api.transcripts.getLive, { room_key: solo });
  expect(live.team_id).toBe(String(team));
  expect(live.personal).toBe(true);
});

test("Scribe's arrival makes the call's board and pins it on the stage, as any first agent's does", async () => {
  const { t, ana, room, anaAgent, as, seat, call } = await seed();
  const scheduled = () =>
    t.run(async (ctx: any) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("ensureBoardForFeed")).map((f: any) => f.args[0]));
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  const [forScribe] = await scheduled();
  expect(forScribe).toMatchObject({ conversation_id: anaAgent });
  expect(forScribe.pin).toBeUndefined();
  await t.mutation(internal.callStage.ensureBoardForFeed, forScribe);
  const board = (await call()).board_doc_id;
  expect(board).toBeDefined();
  const pins = await t.run(async (ctx: any) => await ctx.db.query("call_stage_pins").collect());
  expect(pins.map((p: any) => p.ref)).toEqual([`doc:${board}`]);
});

test("a board someone opened for themselves goes on the stage when Scribe joins", async () => {
  const { t, ana, room, anaAgent, as, seat, call } = await seed();
  const opened = await as(String(ana)).mutation(api.callStage.openCallBoard, { room_key: room });
  const pins = () => t.run(async (ctx: any) => (await ctx.db.query("call_stage_pins").collect()).map((p: any) => p.ref));
  expect(await pins()).toEqual([]);
  const claim = await as(String(ana)).mutation(api.transcriptsScribe.inviteScribe, { room_key: room });
  await seat(String(ana), String(anaAgent), claim.claim_id);
  const [forScribe] = await t.run(async (ctx: any) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name.includes("ensureBoardForFeed")).map((f: any) => f.args[0]),
  );
  expect(forScribe).toMatchObject({ conversation_id: anaAgent, scribe: true });
  await t.mutation(internal.callStage.ensureBoardForFeed, forScribe);
  expect(String((await call()).board_doc_id)).toBe(String(opened.doc_id));
  expect(await pins()).toEqual([`doc:${opened.doc_id}`]);
  // Run again (a replay): still one pin.
  await t.mutation(internal.callStage.ensureBoardForFeed, forScribe);
  expect(await pins()).toEqual([`doc:${opened.doc_id}`]);
});
