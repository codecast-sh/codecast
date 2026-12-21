// A kill reaches its machine only as a kill_session row, and any of the
// user's machines' heartbeats closes a row older than the command TTL as
// "expired_ttl". On 2026-12-08 a Mac host's daemon was frozen and restarted by
// its watchdog every few minutes; 23 sessions killed from the web in that
// window kept their agents running under killed cards, because the kills
// expired on the owner's other machines' beats and nothing sent them again.
// The machine's first beat back now sends again the kills it missed.
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { api } from "./_generated/api";
import { reissueMissedKills } from "./daemonCommandUtils";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

const TOKEN = "owner-cli-token";
const MIN = 60_000;
const T0 = Date.parse("2026-12-08T04:40:00Z");
// The Mac host is a cloud machine; the desk is another machine of the same account that keeps beating.
const BOX = "intern-box";
const DESK = "desk";

async function world() {
  setSystemTime(new Date(T0));
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx: any) => {
    const id = await ctx.db.insert("users", { name: "Owner" });
    await ctx.db.insert("api_tokens", { user_id: id, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    return id;
  });
  const asUser = t.withIdentity({ subject: `${user}|session` });
  const at = (minutes: number) => setSystemTime(new Date(T0 + minutes * MIN));
  const conversation = (session_id: string, owner_device_id: string) => t.run((ctx: any) => ctx.db.insert("conversations", {
    user_id: user, session_id, agent_type: "claude_code", status: "active", started_at: T0, updated_at: T0,
    message_count: 3, is_private: false, owner_device_id,
  }));
  const beat = async (device: string) => {
    await t.mutation(api.users.daemonHeartbeat, { api_token: TOKEN, version: "1.1.376", platform: device === BOX ? "darwin" : "linux", pid: 1, device_id: device, is_remote_device: device === BOX } as any);
    // What the beat scheduled runs as its own mutation, as the scheduler would run it.
    await new Promise((done) => setTimeout(done, 20));
    await t.finishInProgressScheduledFunctions();
  };
  // The desk beats well inside the online window throughout, so only the box ever comes back.
  const desk = async (...minutes: number[]) => { for (const m of minutes) { at(m); await beat(DESK); } };
  const kill = (id: any) => asUser.mutation(api.conversations.killSession, { conversation_id: id });
  const kills = async () => (await t.run((ctx: any) => ctx.db.query("daemon_commands").collect()))
    .filter((c: any) => c.command === "kill_session")
    .map((c: any) => ({ ...c, parsed: JSON.parse(c.args) }));
  const waiting = async () => (await kills()).filter((c) => c.executed_at === undefined);
  // The box beats at 04:40 and 04:41, then its daemon freezes. The sessions are
  // killed from the web at 04:42, `meanwhile` runs at 04:43, the desk's beats
  // close the kills nobody ran, and the box's watchdog-restarted daemon beats
  // again at 04:50.
  const awayWhileKilled = async (ids: any[], meanwhile: () => Promise<unknown> = async () => {}) => {
    await beat(BOX);
    await desk(0);
    at(1);
    await beat(BOX);
    await desk(1);
    at(2);
    for (const id of ids) await kill(id);
    await desk(2);
    at(3);
    await meanwhile();
    await desk(3.5, 5, 6.5, 8, 9.5);
    at(10);
    await beat(BOX);
  };
  return { t, user, asUser, at, conversation, beat, desk, kill, kills, waiting, awayWhileKilled };
}

describe("a kill sent while its machine was away reaches it when the machine comes back", () => {
  test("the first beat back sends the expired kills again, once, and again after a second freeze", async () => {
    const w = await world();
    const boxA = await w.conversation("s-box-a", BOX);
    const boxB = await w.conversation("s-box-b", BOX);
    const onDesk = await w.conversation("s-desk", DESK);
    await w.awayWhileKilled([boxA, boxB, onDesk]);

    // Nobody ran the three kills: a desk beat closed each one past the TTL.
    const expired = (await w.kills()).filter((c) => c.error === "expired_ttl");
    expect(expired.map((c) => c.parsed.conversation_id).sort()).toEqual([boxA, boxB, onDesk].sort());
    // The box's first beat back sent its own two again: the same kill, broadcast as before.
    const sent = await w.waiting();
    expect(sent.map((c) => c.parsed.conversation_id).sort()).toEqual([boxA, boxB].sort());
    for (const c of sent) {
      const original = expired.find((k) => k.parsed.conversation_id === c.parsed.conversation_id)!;
      expect(c.parsed).toEqual({ ...original.parsed, reissue_of: original._id });
      expect(c.target_device_id).toBeUndefined();
    }

    // Another beat while the box stays up sends nothing more.
    w.at(10.5);
    await w.beat(BOX);
    expect(await w.waiting()).toHaveLength(2);

    // It freezes again before running them; they expire, and the next first beat back sends them again.
    await w.desk(11, 12.5, 14, 15.5, 17);
    expect(await w.waiting()).toHaveLength(0);
    w.at(18);
    await w.beat(BOX);
    const again = await w.waiting();
    expect(again.map((c) => c.parsed.conversation_id).sort()).toEqual([boxA, boxB].sort());
    expect(again.map((c) => c.parsed.reissue_of).sort()).toEqual(sent.map((c) => c._id).sort());
  });

  test("a session started again after its kill keeps running", async () => {
    const w = await world();
    const resumed = await w.conversation("s-resumed", BOX);
    const restarted = await w.conversation("s-restarted", BOX);
    const newAgent = await w.conversation("s-new-agent", BOX);
    const stillKilled = await w.conversation("s-still-killed", BOX);
    const agent = (session_id: string, conversation_id: any, agent_started_at: number) => w.t.run((ctx: any) => ctx.db.insert("managed_sessions", {
      session_id, conversation_id, user_id: w.user, pid: 1, started_at: T0, last_heartbeat: T0 + 3 * MIN, agent_started_at,
    }));
    await w.awayWhileKilled([resumed, restarted, newAgent, stillKilled], async () => {
      // The web's gentle Resume leaves the kill stamp and queues a resume_session.
      await w.asUser.mutation(api.users.resumeSession, { conversation_id: resumed });
      // A restart, a delivered message or an undismiss clears the stamp.
      await w.t.run((ctx: any) => ctx.db.patch(restarted, { inbox_killed_at: undefined }));
      // An agent process younger than the kill is not the one the kill meant.
      await agent("s-new-agent", newAgent, T0 + 3 * MIN);
      // The agent the kill meant, older than it, is no reason to hold back.
      await agent("s-still-killed", stillKilled, T0 - 30 * MIN);
    });
    expect((await w.waiting()).filter((c) => c.parsed.reissue_of).map((c) => c.parsed.conversation_id)).toEqual([stillKilled]);
  });

  test("only a kill that closed unrun while the machine was away, or is past the TTL and still open, goes out again", async () => {
    const w = await world();
    const ids: Record<string, any> = {};
    for (const name of ["before", "ran", "killedAgain", "unclosed", "gone", "notKilled", "elsewhere"]) {
      ids[name] = await w.conversation(`s-${name}`, name === "elsewhere" ? DESK : BOX);
      if (name !== "notKilled") await w.t.run((ctx: any) => ctx.db.patch(ids[name], { inbox_killed_at: T0 }));
    }
    const killRow = async (minutes: number, name: string, fields: Record<string, unknown> = {}) => {
      w.at(minutes);
      await w.t.run((ctx: any) => ctx.db.insert("daemon_commands", {
        user_id: w.user, command: "kill_session", created_at: T0 + minutes * MIN,
        args: JSON.stringify({ conversation_id: ids[name], session_id: `s-${name}`, cause: "killSession" }), ...fields,
      }));
    };
    const closed = { executed_at: T0 + 17 * MIN, error: "expired_ttl" };
    // The box went away at 04:50 and is back at 05:10. Rows go in by creation time, which never runs backwards.
    await killRow(1, "before", { executed_at: T0 + 6 * MIN, error: "expired_ttl" });
    await killRow(12, "ran", { executed_at: T0 + 12.5 * MIN, result: "killed" });
    await killRow(12, "killedAgain", closed);
    await killRow(12, "gone", closed);
    await killRow(12, "notKilled", closed);
    await killRow(12, "elsewhere", closed);
    // The beat closes at most 50 rows at a time, so a stale one can still be open.
    await killRow(20, "unclosed");
    // A person killed this one again a minute ago; that kill is still on its way.
    await killRow(29, "killedAgain");
    await w.t.run((ctx: any) => ctx.db.delete(ids.gone));
    w.at(30);
    const sent = await w.t.run((ctx: any) => reissueMissedKills(ctx, w.user, BOX, T0 + 10 * MIN, T0 + 30 * MIN));
    expect(sent).toEqual([ids.unclosed]);
  });
});
