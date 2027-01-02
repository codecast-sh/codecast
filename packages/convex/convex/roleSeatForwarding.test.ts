// An agent's message, or a worker's report, sent to a role's earlier seat
// reaches the seat that speaks for the role now (ct-122299).
//
// The report: @infra was restarted fresh, other sessions kept writing to the
// old session's id, and the message woke it, so two sessions answered as the
// role. These move a seat through the real doors (restart --fresh, adopt,
// handoff) and send through the public functions the CLI and the web call.
//
//   agent    a send from a session goes to the current seat, names the id it was
//            sent to, and its receipt names where it went
//   worker   so do a worker's reports: its own send, its settle, and what became
//            of its worktree; the current seat can give it more work. A seat
//            someone else runs hears only of workers that person can read
//   chat     an agent's mention of the old seat, and its answer to one the old
//            seat made, go to the current seat
//   person   what a person writes to the old session stays there
//   revived  once they bring it back, so does what comes of its new work: its new workers' reports, and answers
//            to what it asked since
//   as today a flow run's brief to its subject, a retired role, a role with no session, a seat back in place, and
//            a sender that could not reach the old session
// Run: bun test convex/roleSeatForwarding.test.ts
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { checkConversationAccess } from "./privacy";

setDefaultTimeout(60_000);

const TOKEN = "ashot-token";
const OUTSIDER_TOKEN = "outsider-token";
const MATE_TOKEN = "mate-token";

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const seed = await t.run(async (ctx) => {
    const ashot = await ctx.db.insert("users", { name: "Ashot" });
    const outsider = await ctx.db.insert("users", { name: "Outsider" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    for (const [user, token] of [[ashot, TOKEN], [outsider, OUTSIDER_TOKEN], [mate, MATE_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(token), name: "t", created_at: 1, last_used_at: 1 });
    }
    const team = await ctx.db.insert("teams", { name: "Acme", features: { org: true, chat: true }, invite_code: "acme-seat-forwarding", created_at: now });
    for (const user of [ashot, mate]) await ctx.db.insert("team_memberships", { team_id: team, user_id: user, role: "admin", joined_at: now });
    await ctx.db.insert("devices", { user_id: ashot, device_id: "ashot-box", label: "ashot-box", platform: "linux", last_seen: now });
    const session = (short: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: ashot, team_id: team, agent_type: "claude_code", session_id: `sess-${short}`, short_id: short,
      started_at: now - 3_600_000, updated_at: now - 3_600_000, message_count: 12, is_private: false, status: "active",
      owner_device_id: "ashot-box", project_path: "/home/ashot/src/acme", title: `Session ${short}`, ...extra,
    } as any);
    const seat = await session("jxseat1");
    return {
      ashot, outsider, mate, team, seat,
      channel: await ctx.db.insert("chat_channels", { team_id: team, name: "eng", kind: "public", created_by: ashot, created_at: now, updated_at: now } as any),
      spare: await session("jxspare"),
      mates: await session("jxmates", { user_id: mate, owner_device_id: undefined }),
      sender: await session("jxsendr"),
      // Finished, so it stays under the earlier seat: one still running moves with the seat (orgRoles.seatWorkers.test.ts).
      worker: await session("jxworkr", { parent_conversation_id: seat, is_subagent: true, spawned_by_conversation_id: seat, status: "completed" }),
      stranger: await session("jxstrng", { user_id: outsider, team_id: undefined, is_private: true, owner_device_id: undefined }),
    };
  });
  const asAshot = t.withIdentity({ subject: `${seed.ashot}|test` });
  const role = await asAshot.mutation(anyApi.orgRoles.create, { name: "Infra lead", handle: "infra", team_id: seed.team, provision: false });
  const role_id = String(role._id);
  await t.mutation(anyApi.orgRoles.provision, { api_token: TOKEN, role_id, adopt_conversation_id: String(seed.seat) });

  const get = (id: any): Promise<any> => t.run((ctx: any) => ctx.db.get(id));
  const restart = async () => String((await t.mutation(anyApi.orgRoles.restart, { api_token: TOKEN, role_id, fresh: true })).conversation_id);
  const adopt = async (session: string) => String((await t.mutation(anyApi.orgRoles.adopt, { api_token: TOKEN, role_id, session })).conversation_id);
  // Done stamps both with one time (pendingMessageWrites endedByDone).
  const done = (id: any) => t.run((ctx: any) => ctx.db.patch(id, { inbox_done_at: now + 1, inbox_killed_at: now + 1 }));
  const handoff = async () => String((await t.action(anyApi.handoff.start, { api_token: TOKEN, conversation_id: "jxseat1" })).session.conversation_id);
  const send = (to: string, extra: Record<string, unknown> = {}): Promise<any> =>
    t.mutation(anyApi.pendingMessages.sendSessionMessage, { api_token: TOKEN, to, from: "jxsendr", body: "may I read the prod keys?", ...extra });
  const queuedIn = (id: any, text: string): Promise<any[]> => t.run(async (ctx: any) =>
    (await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect()).filter((m: any) => m.content.includes(text)));
  // What the worker's daemon and transcript report as it ends a turn, then the check that tells its lead.
  let turns = 0;
  const settle = async (line: string, id: any = seed.worker): Promise<any> => {
    const at = now + ++turns;
    const agent_status = "done", message_count = 12 + turns * 5;
    await t.run(async (ctx: any) => {
      // Its queue is drained: whatever it was sent, it has read.
      for (const m of await ctx.db.query("pending_messages").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).collect()) await ctx.db.patch(m._id, { status: "delivered" });
      await ctx.db.patch(id, { has_pending_messages: false, message_count, thread_state: line, thread_state_status: "done", thread_state_at: at, thread_state_msg_count: message_count });
      const row = await ctx.db.query("managed_sessions").withIndex("by_conversation_id", (q: any) => q.eq("conversation_id", id)).first();
      if (row) await ctx.db.patch(row._id, { agent_status, agent_status_updated_at: at });
      else await ctx.db.insert("managed_sessions", { session_id: (await ctx.db.get(id)).session_id, conversation_id: id, user_id: seed.ashot, pid: 1, started_at: now, last_heartbeat: now, agent_status, agent_status_updated_at: at });
    });
    return t.mutation(anyApi.workerSettle.tellParent, { conversation_id: id, status_ts: at });
  };
  // A person writes to the retired session and it is back at work, some time after its seat moved.
  const revive = async (id: any = seed.seat) => {
    await Bun.sleep(5);
    await send(String(id), { from: undefined, body: "pick this up again" });
    await t.run((ctx: any) => ctx.db.patch(id, { inbox_killed_at: undefined, status: "active" }));
    await Bun.sleep(5);
  };
  // A worker `parent` starts now.
  const hire = (short: string, parent: any = seed.seat): Promise<any> => t.run(async (ctx: any) => {
    const { _id, _creationTime, ...row } = await ctx.db.get(seed.worker);
    return ctx.db.insert("conversations", { ...row, session_id: `sess-${short}`, short_id: short, title: `Session ${short}`, parent_conversation_id: parent, spawned_by_conversation_id: parent });
  });
  // The seat goes to a teammate's session, as when they adopt one of their own for the role.
  const adoptMates = async () => {
    await t.mutation(anyApi.orgRoles.adopt, { api_token: MATE_TOKEN, role_id, session: "jxmates" });
    expect(String((await get(seed.mates)).standing_role_id)).toBe(role_id);
    return String(seed.mates);
  };
  // A line an agent session posts in #eng.
  const post = (content: string, extra: Record<string, unknown> = {}): Promise<any> =>
    t.mutation(anyApi.chat.sendMessage, { api_token: TOKEN, channel_id: seed.channel, content, origin: "agent", origin_session_id: "jxsendr", ...extra });
  return { t, now, seed, role_id, asAshot, get, restart, adopt, done, adoptMates, handoff, send, post, queuedIn, settle, revive, hire };
}
type World = Awaited<ReturnType<typeof world>>;

/** A send to `to` landed once in `seat`, says the id it was sent to, and its receipt names both. */
async function expectForwarded(w: World, to: string, seat: string) {
  const receipt = await w.send(to);
  const row = await w.get(receipt.message_id);
  expect(String(row.conversation_id)).toBe(seat);
  expect(row.content).toContain("may I read the prod keys?");
  expect(row.content).toContain(to);
  // Its short id, or a longer prefix when another session shares that (distinctShortRef).
  expect([(await w.get(seat)).short_id, seat.slice(0, receipt.to_short_id.length)]).toContain(receipt.to_short_id);
  expect(JSON.stringify(receipt)).toContain(to);
}

/** A send landed in the session it named, with today's receipt. */
async function expectStayed(w: World, to: string, id: any, extra: Record<string, unknown> = {}) {
  const receipt = await w.send(to, extra);
  expect(String((await w.get(receipt.message_id)).conversation_id)).toBe(String(id));
  expect(receipt.to_short_id).toBe(to);
}

describe("an agent's message to a role's earlier seat", () => {
  test("after a fresh restart reaches the new seat, and the retired session is not woken", async () => {
    const w = await world();
    const seat = await w.restart();
    const before = await w.get(w.seed.seat);
    await expectForwarded(w, "jxseat1", seat);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
    const after = await w.get(w.seed.seat);
    expect([after.status, after.inbox_killed_at]).toEqual([before.status, before.inbox_killed_at]);
  });

  test("goes through without --wake, since the session that takes it is not the killed one", async () => {
    const w = await world();
    const seat = await w.restart();
    const receipt = await w.send("jxseat1", { wake: false });
    expect(String((await w.get(receipt.message_id)).conversation_id)).toBe(seat);
  });

  test("reaches the current seat when a person marked the earlier one done, and a done current seat still refuses", async () => {
    const w = await world();
    const seat = await w.restart();
    await w.done(w.seed.seat);
    await expectForwarded(w, "jxseat1", seat);
    await w.done(seat);
    await expect(w.send("jxseat1")).rejects.toThrow("This session is done");
  });

  test("after an adopt reaches the adopted session", async () => {
    const w = await world();
    const seat = await w.adopt("jxspare");
    expect(seat).toBe(String(w.seed.spare));
    await expectForwarded(w, "jxseat1", seat);
  });

  test("after a handoff reaches the continuation", async () => {
    const w = await world();
    await expectForwarded(w, "jxseat1", await w.handoff());
  });

  test("after two restarts in a row reaches the current seat from either earlier one", async () => {
    const w = await world();
    const second = await w.restart();
    // The second restart is a real one only once the first seat has run.
    await w.t.run((ctx: any) => ctx.db.patch(second as any, { message_count: 5 }));
    const third = await w.restart();
    expect(new Set([String(w.seed.seat), second, third]).size).toBe(3);
    await expectForwarded(w, "jxseat1", third);
    const receipt = await w.send(second);
    expect(String((await w.get(receipt.message_id)).conversation_id)).toBe(third);
  });

  test("shows in --status under the id it was sent to", async () => {
    const w = await world();
    const seat = await w.restart();
    const receipt = await w.send("jxseat1");
    expect(String((await w.get(receipt.message_id)).conversation_id)).toBe(seat);
    const status = await w.t.query(anyApi.pendingMessages.sendStatus, { api_token: TOKEN, to: "jxseat1", from: "jxsendr" });
    expect(status.sends.map((s: any) => s.ref)).toEqual([String(receipt.message_id).slice(-6)]);
  });
});

describe("a worker's report to a role's earlier seat", () => {
  test("its own send reaches the current seat and still counts as its report", async () => {
    const w = await world();
    const seat = await w.restart();
    const receipt = await w.send("jxseat1", { from: "jxworkr", body: "keys audited", intent: "done" });
    const row = await w.get(receipt.message_id);
    expect(String(row.conversation_id)).toBe(seat);
    expect(row.content).toContain("jxseat1");
    // Without this the settle check reports the same result a second time.
    const worker = await w.get(w.seed.worker);
    expect(worker.reported_to_parent_at).toBeGreaterThan(0);
    expect(worker.worker_return).toBe("done");
  });

  test("its settle wakes the current seat, not the retired session", async () => {
    const w = await world();
    const seat = await w.restart();
    expect(await w.settle("Keys audited, two to rotate")).toEqual({ told: 1 });
    const [report, ...more] = await w.queuedIn(seat, "Keys audited, two to rotate");
    expect(more).toEqual([]);
    expect(report.content).toContain("jxworkr");
    expect(report.content).toContain("jxseat1");
    expect(await w.queuedIn(w.seed.seat, "Keys audited")).toEqual([]);
  });

  test("the current seat can give it more work, and hears of that once", async () => {
    const w = await world();
    const seat = await w.restart();
    expect(await w.settle("Keys audited")).toEqual({ told: 1 });
    expect((await w.settle("Still tidying")).told).toBe(0);
    // Another session's note asks nothing for its lead.
    await w.send("jxworkr", { body: "fyi, main is red" });
    expect((await w.get(w.seed.worker)).worker_return).toBe("done");

    const asked = await w.send("jxworkr", { from: seat, body: "now rotate them" });
    const worker = await w.get(w.seed.worker);
    expect(worker.worker_return).toBeUndefined();
    expect(String(worker.worker_request_id)).toBe(String(asked.message_id));
    expect(await w.settle("Both keys rotated")).toEqual({ told: 1 });
    expect((await w.settle("Both keys rotated")).told).toBe(0);
    expect(await w.queuedIn(seat, "Both keys rotated")).toHaveLength(1);
    expect(await w.queuedIn(w.seed.seat, "Both keys rotated")).toEqual([]);
  });

  test("a report it sends itself for that work is not told a second time by its settle", async () => {
    const w = await world();
    const seat = await w.restart();
    await w.settle("Keys audited");
    await w.send("jxworkr", { from: seat, body: "now rotate them" });
    await w.t.run(async (ctx: any) => {
      const { worker_request_id } = await ctx.db.get(w.seed.worker);
      await ctx.db.patch(worker_request_id, { status: "delivered" });
    });
    await w.send("jxseat1", { from: "jxworkr", body: "both rotated", intent: "done" });
    expect((await w.settle("Both rotated")).told).toBe(0);
    expect(await w.queuedIn(seat, "oth rotated")).toHaveLength(1);
  });

  for (const by of ["the new seat's id", "the role's handle"]) test(`one addressed by ${by} counts as its report too`, async () => {
    const w = await world();
    const seat = await w.restart();
    await w.send(by === "the role's handle" ? "@infra" : seat, { from: "jxworkr", body: "keys audited", intent: "done" });
    expect((await w.get(w.seed.worker)).worker_return).toBe("done");
    expect((await w.settle("Keys audited")).told).toBe(0);
    expect(await w.queuedIn(seat, "eys audited")).toHaveLength(1);
  });

  test("the current seat may restart its predecessor's killed worker without --wake; another session may not", async () => {
    const w = await world();
    const seat = await w.restart();
    await w.t.run((ctx: any) => ctx.db.patch(w.seed.worker, { inbox_killed_at: Date.now() }));
    await expect(w.send("jxworkr", { wake: false })).rejects.toThrow(/was killed/);
    expect((await w.send("jxworkr", { from: seat, wake: false })).message_id).toBeTruthy();
  });

  describe("when a teammate runs the current seat", () => {
    const makePrivate = (w: World, id: any) => w.t.run((ctx: any) => ctx.db.patch(id, { is_private: true, team_visibility: "private" }));

    test("a worker that teammate can read is told to it", async () => {
      const w = await world();
      const seat = await w.adoptMates();
      expect(await w.settle("Keys audited")).toEqual({ told: 1 });
      expect(await w.queuedIn(seat, "Keys audited")).toHaveLength(1);
      expect(await w.queuedIn(w.seed.seat, "Keys audited")).toEqual([]);
    });

    test("a private worker's settle and worktree note never reach it", async () => {
      const w = await world();
      const seat = await w.adoptMates();
      await makePrivate(w, w.seed.worker);
      await w.settle("SECRET state");
      await w.t.mutation(anyApi.subagentFleet.reportMergeBack, { api_token: TOKEN, conversation_id: w.seed.worker, state: "conflict", files: ["SECRET.ts"] });
      expect(await w.queuedIn(seat, "SECRET")).toEqual([]);
      expect(await w.queuedIn(seat, "jxworkr")).toEqual([]);
    });

    test("nor does a private sibling ride along with one it can read", async () => {
      const w = await world();
      const seat = await w.adoptMates();
      await w.t.run(async (ctx: any) => {
        const { _id, _creationTime, ...row } = await ctx.db.get(w.seed.worker);
        const hidden = await ctx.db.insert("conversations", { ...row, session_id: "sess-jxhiddn", short_id: "jxhiddn", title: "SECRET title", is_private: true, team_visibility: "private",
          thread_state: "SECRET state", thread_state_status: "done", thread_state_at: w.now, thread_state_msg_count: row.message_count });
        await ctx.db.insert("managed_sessions", { session_id: "sess-jxhiddn", conversation_id: hidden, user_id: w.seed.ashot, pid: 2, started_at: w.now, last_heartbeat: w.now, agent_status: "done", agent_status_updated_at: w.now });
      });
      expect(await w.settle("Keys audited")).toEqual({ told: 1 });
      const [report] = await w.queuedIn(seat, "Keys audited");
      expect(report.content).not.toMatch(/SECRET|jxhiddn/);
    });
  });

  test("what became of its worktree reaches the current seat", async () => {
    const w = await world();
    const seat = await w.restart();
    await w.t.mutation(anyApi.subagentFleet.reportMergeBack, { api_token: TOKEN, conversation_id: w.seed.worker, state: "conflict", files: ["src/keys.ts"] });
    const [note, ...more] = await w.queuedIn(seat, "src/keys.ts");
    expect(more).toEqual([]);
    expect(note.content).toContain("jxseat1");
    expect(String(note.moved_from_conversation_id)).toBe(String(w.seed.seat));
    expect(await w.queuedIn(w.seed.seat, "src/keys.ts")).toEqual([]);
  });
});

describe("an agent's chat line", () => {
  // Two agent members, so the room takes turns; the role's comes last on its own.
  const addMembers = (w: World) => w.t.run(async (ctx: any) => {
    const row = { channel_id: w.seed.channel, added_by: w.seed.ashot, added_at: w.now };
    await ctx.db.insert("chat_channel_agents", { ...row, conversation_id: w.seed.spare, short_id: "jxspare" });
    await ctx.db.insert("chat_channel_agents", { ...row, role_id: w.role_id, short_id: "or-1" });
  });

  test("naming the old seat wakes the current one, says which id it named, and the receipt says where it went", async () => {
    const w = await world();
    const seat = await w.restart();
    const killed = (await w.get(w.seed.seat)).inbox_killed_at;
    const sent = await w.post("@jxseat1 may I read the prod keys?");
    const [wake, ...more] = await w.queuedIn(seat, "prod keys");
    expect(more).toEqual([]);
    expect(wake.content).toContain("(Sent to jxseat1, an earlier session of your role.)");
    expect(String(wake.moved_from_conversation_id)).toBe(String(w.seed.seat));
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
    expect((await w.get(w.seed.seat)).inbox_killed_at).toBe(killed);
    expect(sent.mention_wakes).toMatchObject({ roles: 0, sessions: 1, skipped: [], redirected: [{ named: "jxseat1", role_id: w.role_id }] });
    expect(seat.startsWith(sent.mention_wakes.redirected[0].to) || (await w.get(seat)).short_id === sent.mention_wakes.redirected[0].to).toBe(true);
  });

  for (const also of ["@infra", "@jxspare"]) test(`naming the old seat and ${also} wakes the current seat once`, async () => {
    const w = await world();
    const seat = await w.adopt("jxspare");
    for (const line of [`@jxseat1 ${also} may I read the prod keys?`, `${also} @jxseat1 may I read the prod keys?`]) {
      const { mention_wakes } = await w.post(line);
      expect(mention_wakes.roles + mention_wakes.sessions).toBe(1);
    }
    expect(await w.queuedIn(seat, "prod keys")).toHaveLength(2);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
  });

  test("the current seat naming its predecessor still reaches it", async () => {
    const w = await world();
    const seat = await w.adopt("jxspare");
    await w.post("@jxseat1 may I read the prod keys?", { origin_session_id: "jxspare" });
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toHaveLength(1);
    expect(await w.queuedIn(seat, "prod keys")).toEqual([]);
  });

  test("answering a mention the old seat made reaches the current one", async () => {
    const w = await world();
    const ask = await w.post("@jxsendr may I read the prod keys?", { origin_session_id: "jxseat1" });
    const seat = await w.restart();
    const answer = await w.post("yes, use the vault", { thread_root_id: ask.message_id });
    const [relay, ...more] = await w.queuedIn(seat, "use the vault");
    expect(more).toEqual([]);
    expect(relay.content).toContain("(Sent to jxseat1, an earlier session of your role.)");
    expect(String(relay.moved_from_conversation_id)).toBe(String(w.seed.seat));
    expect(await w.queuedIn(w.seed.seat, "use the vault")).toEqual([]);
    expect(answer.session_relay).toMatchObject({ delivered: true, conversation_id: seat, sent_to_short_id: "jxseat1" });
  });

  test("so does one to an earlier seat a person marked done, but not once the current seat is done too", async () => {
    const w = await world();
    const ask = await w.post("@jxsendr may I read the prod keys?", { origin_session_id: "jxseat1" });
    const seat = await w.restart();
    await w.done(w.seed.seat);
    const answer = await w.post("yes, use the vault", { thread_root_id: ask.message_id });
    expect(answer.session_relay).toMatchObject({ delivered: true, conversation_id: seat, sent_to_short_id: "jxseat1" });
    await w.done(seat);
    const late = await w.post("one more thing", { thread_root_id: ask.message_id });
    expect(late.session_relay).toMatchObject({ delivered: false, skipped: "session_ended" });
  });

  test("the current seat's answer to a line that named the old one goes back to who asked", async () => {
    const w = await world();
    const seat = await w.restart();
    const ask = await w.post("@jxseat1 may I read the prod keys?");
    const answer = await w.post("yes, use the vault", { thread_root_id: ask.message_id, origin_session_id: seat });
    expect(answer.session_relay).toMatchObject({ delivered: true, conversation_id: String(w.seed.sender) });
    expect(await w.queuedIn(w.seed.sender, "use the vault")).toHaveLength(1);
  });

  test("in a thread of a room the role is a member of still wakes it, though the reply opens no round", async () => {
    const w = await world();
    const seat = await w.restart();
    const root = await w.t.run((ctx: any) => ctx.db.insert("chat_messages", {
      team_id: w.seed.team, channel_id: w.seed.channel, user_id: w.seed.ashot, content: "keys", created_at: w.now - 1, updated_at: w.now - 1,
    }));
    await addMembers(w);
    await w.post("@jxseat1 may I read the prod keys?", { thread_root_id: root });
    expect(await w.queuedIn(seat, "prod keys")).toHaveLength(1);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
  });

  test("answering it by name too is delivered once", async () => {
    const w = await world();
    const ask = await w.post("@jxsendr may I read the prod keys?", { origin_session_id: "jxseat1" });
    const seat = await w.restart();
    await w.post("@jxseat1 yes, use the vault", { thread_root_id: ask.message_id });
    expect(await w.queuedIn(seat, "use the vault")).toHaveLength(1);
    expect(await w.queuedIn(w.seed.seat, "use the vault")).toEqual([]);
  });

  test("in a room the role is a member of hands it the floor, as naming the role does", async () => {
    const w = await world();
    const seat = await w.restart();
    await addMembers(w);
    const sent = await w.post("@jxseat1 may I read the prod keys?");
    expect(sent.round.floor).toBe("or-1");
    expect(await w.queuedIn(seat, "prod keys")).toHaveLength(1);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
  });

  test("in a private room the new seat's person is not in stays with the old seat", async () => {
    const w = await world();
    const seat = await w.adoptMates();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.seed.channel, { kind: "private" });
      await ctx.db.insert("chat_channel_members", { channel_id: w.seed.channel, user_id: w.seed.ashot, team_id: w.seed.team, role: "admin", joined_at: w.now, added_at: w.now });
    });
    await w.post("@jxseat1 may I read the prod keys?");
    expect(await w.queuedIn(seat, "prod keys")).toEqual([]);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toHaveLength(1);
  });

  test("a person's line naming the old seat reaches the old seat", async () => {
    const w = await world();
    const seat = await w.restart();
    const sent = await w.post("@jxseat1 may I read the prod keys?", { origin: undefined, origin_session_id: undefined });
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toHaveLength(1);
    expect(await w.queuedIn(seat, "prod keys")).toEqual([]);
    expect(sent.mention_wakes.redirected).toBeUndefined();
  });
});

test("what a person types to the old session is delivered there, from every composer", async () => {
  const w = await world();
  const seat = await w.restart();
  const conversation_id = w.seed.seat;
  const sent = await w.asAshot.mutation(anyApi.pendingMessages.sendMessageV2, { command_id: "person-1", client_id: "person-1", conversation_id, content: "person: web composer" });
  expect(sent.status).toBe("acknowledged");
  await w.asAshot.mutation(anyApi.pendingMessages.sendMessageToSession, { conversation_id, content: "person: phone composer", human: true });
  await w.asAshot.mutation(anyApi.pendingMessages.sendSessionMessage, { to: "jxseat1", body: "person: direct", direct: true });
  expect(await w.queuedIn(conversation_id, "person: ")).toHaveLength(3);
  expect(await w.queuedIn(seat, "person: ")).toEqual([]);
  expect((await w.get(conversation_id)).inbox_killed_at).toBeUndefined();
});

describe("an earlier seat a person brought back keeps what it started since", () => {
  const revived = async () => {
    const w = await world();
    const seat = await w.restart();
    await w.revive();
    return { w, old: w.seed.seat, seat };
  };
  const where = async (w: World, receipt: any) => String((await w.get(receipt.message_id)).conversation_id);

  test("its new worker's settle and worktree note, while an older worker's go to the current seat", async () => {
    const { w, old, seat } = await revived();
    const hand = await w.hire("jxnewwk");
    expect(await w.settle("Licence found", hand)).toEqual({ told: 1 });
    await w.t.mutation(anyApi.subagentFleet.reportMergeBack, { api_token: TOKEN, conversation_id: hand, state: "conflict", files: ["src/licence.ts"] });
    for (const text of ["Licence found", "src/licence.ts"]) {
      expect(await w.queuedIn(old, text)).toHaveLength(1);
      expect(await w.queuedIn(seat, text)).toEqual([]);
    }
    expect((await w.queuedIn(old, "Licence found"))[0].content).not.toContain("earlier session of your role");
    expect(await w.settle("Keys audited")).toEqual({ told: 1 });
    expect(await w.queuedIn(seat, "Keys audited")).toHaveLength(1);
    expect(await w.queuedIn(old, "Keys audited")).toEqual([]);
  });

  test("a settle tells each of two workers' leads of its own worker only", async () => {
    const { w, old, seat } = await revived();
    const hand = await w.hire("jxnewwk");
    const ready = (id: any, line: string) => w.t.run(async (ctx: any) => {
      const row = await ctx.db.get(id);
      await ctx.db.patch(id, { thread_state: line, thread_state_status: "done", thread_state_at: w.now, thread_state_msg_count: row.message_count });
      await ctx.db.insert("managed_sessions", { session_id: row.session_id, conversation_id: id, user_id: row.user_id, pid: 2, started_at: w.now, last_heartbeat: w.now, agent_status: "done", agent_status_updated_at: w.now });
    });
    await ready(w.seed.worker, "Keys audited");
    await w.settle("Licence found", hand);
    expect(await w.queuedIn(old, "jxworkr")).toEqual([]);
    await w.settle("Keys audited");
    expect(await w.queuedIn(seat, "jxworkr")).toHaveLength(1);
    expect(await w.queuedIn(seat, "jxnewwk")).toEqual([]);
  });

  test("its new worker's own report, which counts as one", async () => {
    const { w, old } = await revived();
    const hand = await w.hire("jxnewwk");
    const receipt = await w.send("jxseat1", { from: "jxnewwk", body: "licence found", intent: "done" });
    expect(await where(w, receipt)).toBe(String(old));
    expect(receipt.sent_to_short_id).toBeUndefined();
    expect((await w.get(hand)).worker_return).toBe("done");
    expect((await w.settle("Licence found", hand)).told).toBe(0);
  });

  test("its new worker is not the current seat's: no restart without --wake, and its send there is no report", async () => {
    const { w, seat } = await revived();
    const hand = await w.hire("jxnewwk");
    await w.send(seat, { from: "jxnewwk", body: "fyi", intent: "done" });
    expect((await w.get(hand)).worker_return).toBeUndefined();
    await w.t.run((ctx: any) => ctx.db.patch(hand, { inbox_killed_at: Date.now() }));
    await expect(w.send("jxnewwk", { from: seat, wake: false })).rejects.toThrow(/was killed/);
    expect((await w.send("jxnewwk", { from: "jxseat1", wake: false })).message_id).toBeTruthy();
  });

  test("an older worker it gives new work reports that to it, and the seat's next request goes back to the seat", async () => {
    const { w, old, seat } = await revived();
    await w.send("jxworkr", { from: "jxseat1", body: "find the licence" });
    expect(await w.settle("Licence found")).toEqual({ told: 1 });
    expect(await w.queuedIn(old, "Licence found")).toHaveLength(1);
    await w.send("jxworkr", { from: seat, body: "now rotate the keys" });
    expect(await w.settle("Both keys rotated")).toEqual({ told: 1 });
    expect(await w.queuedIn(seat, "Both keys rotated")).toHaveLength(1);
    expect(await w.queuedIn(old, "Both keys rotated")).toEqual([]);
  });

  test("the answer to what it asked another session, but not that of one it asked before", async () => {
    const w = await world();
    await w.send("jxspare", { from: "jxseat1", body: "which vault?" });
    const seat = await w.restart();
    await w.revive();
    await w.send("jxsendr", { from: "jxseat1", body: "where is the licence?" });
    expect(await where(w, await w.send("jxseat1", { body: "in the vault" }))).toBe(String(w.seed.seat));
    expect(await where(w, await w.send("jxseat1", { from: "jxspare", body: "the main one" }))).toBe(seat);
  });

  test("whatever is edited on its retired anchor later", async () => {
    const { w, old } = await revived();
    const hand = await w.hire("jxnewwk");
    await w.t.run(async (ctx: any) => {
      const anchor = await ctx.db.query("anchors").withIndex("by_conversation", (q: any) => q.eq("conversation_id", old)).first();
      await ctx.db.patch(anchor._id, { clean_chat: true, updated_at: Date.now() + 60_000 });
    });
    await w.settle("Licence found", hand);
    expect(await w.queuedIn(old, "Licence found")).toHaveLength(1);
  });

  test("when it was seated by mistake and given up, or its anchor was taken down by hand", async () => {
    const w = await world();
    await w.adopt("jxspare");
    const seat = await w.adopt("jxsendr");
    await w.revive(w.seed.spare);
    const hand = await w.hire("jxnewwk", w.seed.spare);
    await w.settle("Licence found", hand);
    expect(await w.queuedIn(w.seed.spare, "Licence found")).toHaveLength(1);
    expect(await w.queuedIn(seat, "Licence found")).toEqual([]);

    const v = await world();
    const anchor_id = (await v.get(v.role_id)).anchor_id;
    await v.t.mutation(anyApi.anchors.decommissionAnchor, { api_token: TOKEN, anchor_id });
    await v.t.run((ctx: any) => ctx.db.patch(v.seed.seat, { standing_role_id: undefined, anchor_id: undefined }));
    await v.t.mutation(anyApi.orgRoles.provision, { api_token: TOKEN, role_id: v.role_id, adopt_conversation_id: String(v.seed.spare) });
    await v.revive();
    await v.settle("Licence found", await v.hire("jxnewwk"));
    expect(await v.queuedIn(v.seed.seat, "Licence found")).toHaveLength(1);
    expect(await where(v, await v.send("jxseat1"))).toBe(String(v.seed.spare));
  });

  test("counted from its last time in the seat, not an earlier one", async () => {
    const w = await world();
    await w.adopt("jxspare");
    await w.adopt("jxseat1");
    await Bun.sleep(5);
    const hand = await w.hire("jxnewwk");
    await Bun.sleep(5);
    // Down without a row in the org log.
    await w.t.mutation(anyApi.anchors.decommissionAnchor, { api_token: TOKEN, anchor_id: (await w.get(w.role_id)).anchor_id });
    await w.t.run((ctx: any) => ctx.db.patch(w.seed.seat, { standing_role_id: undefined, anchor_id: undefined }));
    await w.t.mutation(anyApi.orgRoles.provision, { api_token: TOKEN, role_id: w.role_id, adopt_conversation_id: String(w.seed.sender) });
    await w.settle("Licence found", hand);
    expect(await w.queuedIn(w.seed.sender, "Licence found")).toHaveLength(1);
  });

  for (const named of ["", "@jxseat1 "]) test(`a chat answer to its mention${named && ", naming it too"}, once`, async () => {
    const { w, old, seat } = await revived();
    const ask = await w.post("@jxsendr where is the licence?", { origin_session_id: "jxseat1" });
    const answer = await w.post(`${named}use the vault`, { thread_root_id: ask.message_id });
    expect(answer.session_relay).toMatchObject({ delivered: true, conversation_id: String(old) });
    expect(answer.session_relay.sent_to_short_id).toBeUndefined();
    expect(await w.queuedIn(old, "use the vault")).toHaveLength(1);
    expect(await w.queuedIn(seat, "use the vault")).toEqual([]);
  });

  test("a line naming it in a thread it started since, and the current seat's word there is not its answer", async () => {
    const { w, old, seat } = await revived();
    const root = await w.post("looking for the licence", { origin_session_id: "jxseat1" });
    await w.post("@jxseat1 use the vault", { thread_root_id: root.message_id });
    expect(await w.queuedIn(old, "use the vault")).toHaveLength(1);
    expect(await w.queuedIn(seat, "use the vault")).toEqual([]);
    const aside = await w.post("noted", { thread_root_id: root.message_id, origin_session_id: seat });
    expect(aside.session_relay?.delivered ?? false).toBe(false);
  });

  test("a new thread naming it goes to the current seat", async () => {
    const { w, seat } = await revived();
    await w.post("@jxseat1 may I read the prod keys?");
    expect(await w.queuedIn(seat, "prod keys")).toHaveLength(1);
  });

  // The retired agent gets a line out between the seat's move and its process stopping. Nobody brought it back.
  for (const by of ["cast send", "chat"]) test(`not the answer to a retired one's last words, by ${by}`, async () => {
    const w = await world();
    const seat = await w.restart();
    await Bun.sleep(5);
    const line = { origin_session_id: "jxseat1" };
    const ask = by === "chat" ? await w.post("@jxsendr where is the licence?", line) : await w.send("jxsendr", { from: "jxseat1", body: "where is the licence?" });
    expect((await w.get(w.seed.seat)).inbox_killed_at).toBeGreaterThan(0);
    if (by === "chat") await w.post("use the vault", { thread_root_id: ask.message_id });
    else await w.send("jxseat1", { body: "use the vault", wake: false });
    expect(await w.queuedIn(seat, "use the vault")).toHaveLength(1);
    expect(await w.queuedIn(w.seed.seat, "use the vault")).toEqual([]);
  });
});

describe("unchanged", () => {
  test("a retired role's earlier sessions take their own messages", async () => {
    const w = await world();
    const seat = await w.restart();
    await w.t.mutation(anyApi.orgRoles.retire, { api_token: TOKEN, role_id: w.role_id });
    await expectStayed(w, "jxseat1", w.seed.seat);
    await expectStayed(w, (await w.get(seat)).short_id, seat);
  });

  test("so do those of a role whose session was taken down", async () => {
    const w = await world();
    await w.restart();
    const anchor_id = (await w.get(w.role_id)).anchor_id;
    await w.t.mutation(anyApi.anchors.decommissionAnchor, { api_token: TOKEN, anchor_id });
    await expectStayed(w, "jxseat1", w.seed.seat);
  });

  test("a flow run's brief stays with the session the run watches", async () => {
    const w = await world();
    await w.restart();
    await w.t.run((ctx: any) => ctx.db.insert("conversations", {
      user_id: w.seed.ashot, team_id: w.seed.team, agent_type: "claude_code", session_id: "wf-run1", short_id: "jxrunlg", is_workflow_primary: true,
      started_at: w.now, updated_at: w.now, message_count: 1, is_private: false, status: "active",
    }));
    await expectStayed(w, "jxseat1", w.seed.seat, { from: "jxrunlg" });
  });

  // `cast flow run` from an ordinary session: that session is the run's sender (workflow_runs.create).
  test("so does one sent for a run that an ordinary session started, under that session's name", async () => {
    const w = await world();
    const seat = await w.restart();
    await expectStayed(w, "jxseat1", w.seed.seat, { exact: true });
    const [row] = await w.queuedIn(w.seed.seat, "prod keys");
    expect(String(row.from_conversation_id)).toBe(String(w.seed.sender));
    expect(row.content).toContain("jxsendr");
    // Its own agent's messages still go to the role.
    expect(String((await w.get((await w.send("jxseat1")).message_id)).conversation_id)).toBe(seat);
  });

  test("and one from a runner too old to say so, while its run works on that session", async () => {
    const w = await world();
    const seat = await w.restart();
    const run = await w.t.run((ctx: any) => ctx.db.insert("workflow_runs", {
      user_id: w.seed.ashot, status: "running", node_statuses: [], primary_conversation_id: w.seed.sender, subject_conversation_id: w.seed.seat, created_at: w.now, updated_at: w.now,
    }));
    await expectStayed(w, "jxseat1", w.seed.seat);
    // Another session's message to the run's subject is not the run's.
    const other = await w.send("jxseat1", { from: "jxworkr" });
    expect(String((await w.get(other.message_id)).conversation_id)).toBe(seat);
    await w.t.run((ctx: any) => ctx.db.patch(run, { status: "completed" }));
    expect(String((await w.get((await w.send("jxseat1")).message_id)).conversation_id)).toBe(seat);
  });

  for (const status of ["running", "paused"]) {
    test(`an older ${status} runner is found after 20 other runs`, async () => {
      const w = await world();
      await w.restart();
      await w.t.run(async (ctx: any) => {
        const row = { user_id: w.seed.ashot, status, node_statuses: [], subject_conversation_id: w.seed.seat, created_at: w.now, updated_at: w.now };
        for (let i = 0; i < 20; i++) await ctx.db.insert("workflow_runs", { ...row, primary_conversation_id: w.seed.worker });
        await ctx.db.insert("workflow_runs", { ...row, primary_conversation_id: w.seed.sender });
      });
      await expectStayed(w, "jxseat1", w.seed.seat);
    });
  }

  test("a slash command stays with the session it was typed for", async () => {
    const w = await world();
    await w.restart();
    await expectStayed(w, "jxseat1", w.seed.seat, { raw: true, body: "/model opus" });
  });

  test("the current seat can still write to its predecessor", async () => {
    const w = await world();
    await w.adopt("jxspare");
    await expectStayed(w, "jxseat1", w.seed.seat, { from: "jxspare" });
  });

  test("a sender that cannot reach the old session reaches neither", async () => {
    const w = await world();
    const seat = await w.restart();
    await expect(w.send("jxseat1", { api_token: OUTSIDER_TOKEN, from: "jxstrng" })).rejects.toThrow(/No session found/);
    // Naming someone else's session as the sender opens nothing either.
    await expect(w.send("jxseat1", { api_token: OUTSIDER_TOKEN })).rejects.toThrow(/No session found|not found/);
    expect([...await w.queuedIn(seat, "prod keys"), ...await w.queuedIn(w.seed.seat, "prod keys")]).toEqual([]);
  });
});

// A session's owner can approve one link recipient to write in that session (collab.ts). It says nothing of the
// role's next session, which a different person may run.
describe("a send permission for the old session alone", () => {
  const as = (w: World, user: any) => w.t.withIdentity({ subject: `${user}|test` });
  const openLink = async (w: World, user: any, session: any = w.seed.seat) => {
    await as(w, (await w.get(session)).user_id).mutation(anyApi.conversations.generateShareLink, { conversation_id: session });
    const { share_token } = await w.get(session);
    await as(w, user).mutation(anyApi.conversations.redeemShareToken, { share_token });
  };
  // `user` opens the session's link, asks to write in it, and its owner says yes.
  const approve = async (w: World, user: any, session: any) => {
    await openLink(w, user, session);
    const { grant_id } = await as(w, user).mutation(anyApi.collab.requestSendAccess, { conversation_id: String(session) });
    await as(w, (await w.get(session)).user_id).mutation(anyApi.collab.decideSendAccess, { grant_id, allow: true });
  };
  const approved = async () => {
    const w = await world();
    await approve(w, w.seed.outsider, w.seed.seat);
    await w.t.run((ctx: any) => ctx.db.patch(w.seed.channel, { kind: "community" })); // anyone signed in may post there
    return w;
  };
  const asOutsider = { api_token: OUTSIDER_TOKEN, from: "jxstrng" };
  const inRoom = { api_token: OUTSIDER_TOKEN, origin_session_id: "jxstrng" };
  const moves = [["a fresh restart", (w: World) => w.restart()], ["a teammate's session is adopted", (w: World) => w.adoptMates()]] as const;

  for (const [move, take] of moves) test(`stays with it after ${move}`, async () => {
    const w = await approved();
    const seat = await take(w);
    await expect(w.send(seat, asOutsider)).rejects.toThrow(/No session found/);
    await expect(w.send("jxseat1", { ...asOutsider, wake: false })).rejects.toThrow(/was killed/);
    await expectStayed(w, "jxseat1", w.seed.seat, asOutsider);
    expect(await w.queuedIn(seat, "prod keys")).toEqual([]);
  });

  for (const [move, take] of moves) test(`keeps a chat line naming it there after ${move}`, async () => {
    const w = await approved();
    const seat = await take(w);
    const ask = await w.post("@jxseat1 may I read the prod keys?", inRoom);
    expect([ask.mention_wakes.sessions, ask.mention_wakes.redirected]).toEqual([1, undefined]);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toHaveLength(1);
    expect(await w.queuedIn(seat, "prod keys")).toEqual([]);
  });

  for (const [move, take] of moves) for (const named of ["", "@jxseat1 "]) test(`keeps a thread answer to its mention there after ${move}${named && ", naming it too"}`, async () => {
    const w = await approved();
    await approve(w, w.seed.ashot, w.seed.stranger);
    const ask = await w.post("@jxstrng which vault?", { origin_session_id: "jxseat1" });
    const seat = await take(w);
    await w.post(`${named}the main one`, { ...inRoom, thread_root_id: ask.message_id });
    expect(await w.queuedIn(w.seed.seat, "the main one")).toHaveLength(1);
    expect(await w.queuedIn(seat, "the main one")).toEqual([]);
  });

  test("a teammate's send still forwards, and so do the answers, sent or in chat, of one who can only read it", async () => {
    const w = await world();
    await w.send("jxmates", { from: "jxseat1", body: "which vault?" });
    const ask = await w.post("@jxmates which vault?", { origin_session_id: "jxseat1" });
    await openLink(w, w.seed.mate);
    const seat = await w.restart();
    const mates = { api_token: MATE_TOKEN, from: "jxmates" };
    await w.send("jxseat1", mates); // as a teammate; below, as a reader
    await w.t.run((ctx: any) => ctx.db.patch(w.seed.seat, { is_private: true, team_visibility: "private" }));
    expect(await w.t.run(async (ctx: any) => checkConversationAccess(ctx, w.seed.mate, await ctx.db.get(w.seed.seat)))).toBe("shared");
    await w.send("jxseat1", mates);
    await w.post("may I read the prod keys?", { api_token: MATE_TOKEN, origin_session_id: "jxmates", thread_root_id: ask.message_id });
    expect(await w.queuedIn(seat, "prod keys")).toHaveLength(3);
    expect(await w.queuedIn(w.seed.seat, "prod keys")).toEqual([]);
  });
});

test("a seat adopted back takes its own messages again, and the one between forwards to it", async () => {
  const w = await world();
  await w.adopt("jxspare");
  expect(await w.adopt("jxseat1")).toBe(String(w.seed.seat));
  await expectStayed(w, "jxseat1", w.seed.seat);
  await expectForwarded(w, "jxspare", String(w.seed.seat));
});
