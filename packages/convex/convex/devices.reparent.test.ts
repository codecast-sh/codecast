import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { performReassignToDevice, performReparentSessionToDevice, reassignToDevice } from "./devices";
import { MACHINE_SWITCH_NOTICE_PREFIX, MOVE_INTERRUPT_MESSAGE } from "@codecast/shared/contracts";

// Cross-user device reparent: an OWNER pulls a session run by a TEAMMATE onto
// their OWN machine. Account follows device (user_id -> caller), the immutable
// author is pinned (author_user_id), owners are untouched.
const JASON = "u".repeat(31) + "j"; // original runner/author
const ME = "u".repeat(31) + "m"; // owner + caller
const STRANGER = "u".repeat(31) + "s";

function fixtures(convOverrides: Record<string, any> = {}, ownerRows: any[] = [{ _id: "so1", conversation_id: "conv1", user_id: ME }]) {
  return makeFakeDb({
    users: [
      { _id: JASON, name: "Jason", email: "jason@x.ai" },
      { _id: ME, name: "Me", email: "me@x.ai" },
      { _id: STRANGER, name: "Stranger", email: "s@x.ai" },
    ],
    devices: [
      { _id: "d1", user_id: ME, device_id: "mydev", label: "My-MacBook" },
      { _id: "d2", user_id: JASON, device_id: "jasondev", label: "Jason-MacBook" },
    ],
    conversations: [
      {
        _id: "conv1",
        session_id: "sess1",
        user_id: JASON,
        owner_user_id: ME,
        owner_device_id: "jasondev",
        project_path: "/Users/jason/repo",
        status: "active",
        ...convOverrides,
      },
    ],
    session_owners: ownerRows,
  });
}

const conv = (db: any) => db._tables.conversations.find((c: any) => c._id === "conv1");
const commands = (db: any) => db._tables.daemon_commands ?? db._inserted.filter((i: any) => i.table === "daemon_commands").map((i: any) => i.doc);
const switchNotices = (db: any) => (db._tables.messages ?? []).filter((m: any) => m.subtype === "machine_switch");

describe("performReparentSessionToDevice", () => {
  test("owner pulls a teammate's session onto their own device — account follows device, author pinned", async () => {
    const db = fixtures();
    const result = await performReparentSessionToDevice({ db }, ME as any, {
      session_id: "sess1",
      device_id: "mydev",
    });

    expect(result.cross_user).toBe(true);
    expect(conv(db).user_id).toBe(ME); // now runs + bills under the caller
    expect(conv(db).author_user_id).toBe(JASON); // immutable author pinned to the pre-move runner
    expect(conv(db).owner_device_id).toBe("mydev");
    // Resume enqueued in the CALLER's queue, targeted at the caller's device;
    // the PRE-MOVE runner's device gets a release_session teardown in ITS
    // owner's queue so the source tmux + agent don't linger after the move.
    const cmds = commands(db);
    expect(cmds.length).toBe(2);
    expect(cmds[0].user_id).toBe(ME);
    expect(cmds[0].command).toBe("resume_session");
    expect(cmds[0].target_device_id).toBe("mydev");
    expect(JSON.parse(cmds[0].args).reparented).toBe(true);
    expect(cmds[1].command).toBe("release_session");
    // (user_id is intended to be the pre-move runner's, but makeFakeDb's patch
    // mutates the fetched row in place, so conv.user_id reads post-move here;
    // real Convex returns snapshots and routes it to the runner's queue.)
    expect(cmds[1].target_device_id).toBe("jasondev");
  });

  // ct-85423: a prompt typed in the runner's own terminal names no sender, so
  // readers attribute it to user_id. The move changes user_id, so before the
  // fix every earlier prompt read as the new owner's and only the web-sent
  // ones (stamped) stayed with the person who wrote them.
  test("prompts written before a cross-account move keep their author", async () => {
    const db = fixtures();
    const t0 = Date.now() - 60_000;
    db._tables.messages = [
      { _id: "m1", conversation_id: "conv1", role: "user", content: "first ask, sent from the web", from_user_id: JASON, timestamp: t0 },
      { _id: "m2", conversation_id: "conv1", role: "assistant", content: "on it", timestamp: t0 + 1 },
      { _id: "m3", conversation_id: "conv1", role: "user", content: "second ask, typed in the terminal", timestamp: t0 + 2 },
      { _id: "m4", conversation_id: "conv1", role: "user", content: "", tool_results: [{ tool_use_id: "t1", content: "ok" }], timestamp: t0 + 3 },
      { _id: "m5", conversation_id: "conv1", role: "user", content: "third ask, typed in the terminal", timestamp: t0 + 4 },
    ];
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });

    const row = (id: string) => db._tables.messages.find((m: any) => m._id === id);
    expect(conv(db).user_id).toBe(ME);
    expect(row("m1").from_user_id).toBe(JASON);
    expect(row("m3").from_user_id).toBe(JASON);
    expect(row("m5").from_user_id).toBe(JASON);
    expect(row("m4").from_user_id).toBeUndefined(); // a tool result has no author to keep
    expect(row("m2").from_user_id).toBeUndefined();
    // Open windows refetch the stamped rows behind their tail.
    expect(conv(db).transcript_revision).toBeGreaterThan(0);
  });

  test("a same-account move stamps nothing", async () => {
    const db = fixtures({ user_id: ME, owner_device_id: "mydev2" });
    db._tables.devices.push({ _id: "d4", user_id: ME, device_id: "mydev2", label: "Other" });
    db._tables.messages = [{ _id: "m1", conversation_id: "conv1", role: "user", content: "typed here", timestamp: Date.now() - 1000 }];
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(db._tables.messages[0].from_user_id).toBeUndefined();
  });

  test("the managed-session row is handed over: stale source-account rows are dropped", async () => {
    const db = fixtures();
    db._tables.managed_sessions = [
      // Source machine's row — its daemon keeps heartbeating this after the
      // move, which hid tmux/liveness from the new runner and blocked the
      // destination daemon's register behind the cross-user reclaim guard.
      { _id: "ms1", session_id: "sess1", conversation_id: "conv1", user_id: JASON, pid: 1, tmux_session: "cc-old", last_heartbeat: Date.now() },
      // A second stale row keyed only by conversation (fork/resume drift).
      { _id: "ms2", session_id: "sess1-old", conversation_id: "conv1", user_id: JASON, pid: 2, last_heartbeat: 0 },
      // Unrelated row survives.
      { _id: "ms3", session_id: "other", conversation_id: "convX", user_id: JASON, pid: 3, last_heartbeat: 0 },
    ];
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(db._tables.managed_sessions.map((r: any) => r._id)).toEqual(["ms3"]);
  });

  test("undelivered messages follow the session to its new runner", async () => {
    const db = fixtures();
    db._tables.pending_messages = [
      { _id: "pm1", conversation_id: "conv1", from_user_id: ME, owner_user_id: JASON, status: "pending" },
      { _id: "pm2", conversation_id: "conv1", from_user_id: ME, owner_user_id: JASON, status: "held" },
      { _id: "pm3", conversation_id: "conv1", from_user_id: ME, owner_user_id: JASON, status: "delivered" },
    ];
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(db._tables.pending_messages.map((r: any) => r.owner_user_id)).toEqual([ME, ME, JASON]);
  });

  test("owners are untouched by a device reparent (axes are independent)", async () => {
    const db = fixtures();
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(db._tables.session_owners.map((r: any) => r.user_id)).toEqual([ME]);
  });

  test("author pin is set once — a later cross-account move never overwrites it", async () => {
    const ORIG = "u".repeat(31) + "o";
    const db = fixtures({ author_user_id: ORIG });
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(conv(db).author_user_id).toBe(ORIG); // not overwritten to JASON
  });

  test("same-user reparent (runner onto their own device) does not change account or pin an author", async () => {
    const db = fixtures({ user_id: ME }); // I already run it
    const result = await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(result.cross_user).toBe(false);
    expect(conv(db).user_id).toBe(ME);
    expect(conv(db).author_user_id).toBeUndefined();
    expect(conv(db).owner_device_id).toBe("mydev");
  });

  test("a user who neither runs nor owns the session may not reparent it", async () => {
    const db = fixtures({}, []); // no owner rows
    db._tables.conversations[0].owner_user_id = undefined;
    // give STRANGER a device so the failure is the AUTH check, not the device check
    db._tables.devices.push({ _id: "d3", user_id: STRANGER, device_id: "strangerdev", label: "S" });
    await expect(
      performReparentSessionToDevice({ db }, STRANGER as any, { session_id: "sess1", device_id: "strangerdev" }),
    ).rejects.toThrow(/run or own/);
  });

  // Team access suffices: any teammate may claim a visible session (cast own)
  // and owners may pull, so the pull composes the two instead of dead-ending —
  // the web's "Run on this device" on a team-visible bot session (ct-44344).
  describe("team-visible sessions", () => {
    const TEAM = "team1";
    const teamFixtures = (memberIds: string[], convOverrides: Record<string, any> = {}) => {
      const db = fixtures({ team_id: TEAM, is_private: false, owner_user_id: undefined, ...convOverrides }, []);
      db._tables.team_memberships = memberIds.map((user_id, i) => ({ _id: `tm${i}`, team_id: TEAM, user_id }));
      return db;
    };

    test("a teammate who neither runs nor owns pulls a team-visible session onto their own device", async () => {
      const db = teamFixtures([JASON, ME]);
      const result = await performReparentSessionToDevice({ db }, ME as any, {
        session_id: "sess1",
        device_id: "mydev",
      });
      expect(result.cross_user).toBe(true);
      expect(conv(db).user_id).toBe(ME);
      expect(conv(db).author_user_id).toBe(JASON);
      expect(conv(db).owner_device_id).toBe("mydev");
    });

    test("under session_owners the person who started it keeps a row of their own; off, no row is written", async () => {
      for (const on of [true, false]) {
        const db = teamFixtures([JASON, ME]);
        db._tables.teams = [{ _id: TEAM, name: "T", features: on ? { session_owners: true } : {} }];
        await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
        const rows = db._tables.session_owners.map((r: any) => r.user_id);
        expect(rows).toEqual(on ? [JASON] : []);
        if (on) expect(conv(db).owners_changed_at).toBeGreaterThan(0);
      }
    });

    test("a bot caller does not get the team path — bots can't claim, so they can't pull", async () => {
      const db = teamFixtures([JASON, ME]);
      db._tables.users.find((u: any) => u._id === ME).is_bot = true;
      await expect(
        performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" }),
      ).rejects.toThrow(/run or own/);
    });

    test("a private team session stays unpullable by a non-owner teammate", async () => {
      const db = teamFixtures([JASON, ME], { is_private: true });
      await expect(
        performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" }),
      ).rejects.toThrow(/run or own/);
    });

    test("a non-member of the session's team is still rejected", async () => {
      const db = teamFixtures([JASON]); // ME is not on the team
      await expect(
        performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" }),
      ).rejects.toThrow(/run or own/);
    });

    test("a caller with no user doc is rejected from the team path (fail closed)", async () => {
      const db = teamFixtures([JASON, ME]);
      db._tables.users = db._tables.users.filter((u: any) => u._id !== ME);
      await expect(
        performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" }),
      ).rejects.toThrow(/run or own/);
    });

    // The accept predicate decides WHICH conversation a colliding short id
    // resolves to (findConversationByAnyRefWhere returns the first accepted
    // candidate, newest first). A single team-wide pass would let a teammate's
    // NEWER team-visible session shadow the caller's own — and a pull is
    // destructive (account flip + source teardown). The strict-first resolve
    // guarantees "my own session always wins the collision".
    test("a colliding short id resolves to MY session, not a teammate's newer team-visible one", async () => {
      const db = teamFixtures([JASON, ME], { short_id: "jx7c6zk" }); // teammate's, newer
      // My own OLDER session with the same short id (earlier in the table =
      // older; the short-id scan returns newest first).
      db._tables.conversations.unshift({
        _id: "convMine",
        short_id: "jx7c6zk",
        session_id: "sessMine",
        user_id: ME,
        owner_device_id: "olddev",
        status: "active",
      });
      const result = await performReparentSessionToDevice({ db }, ME as any, {
        session_id: "jx7c6zk",
        device_id: "mydev",
      });
      expect(result.cross_user).toBe(false); // resolved MY session — no account flip
      const mine = db._tables.conversations.find((c: any) => c._id === "convMine");
      expect(mine.owner_device_id).toBe("mydev");
      expect(conv(db).user_id).toBe(JASON); // teammate's session untouched
      expect(conv(db).owner_device_id).toBe("jasondev");
    });
  });

  test("you may only reparent onto your OWN device, not the source machine's", async () => {
    const db = fixtures();
    await expect(
      performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "jasondev" }),
    ).rejects.toThrow(/Unknown device/);
    // nothing moved
    expect(conv(db).user_id).toBe(JASON);
    expect(conv(db).owner_device_id).toBe("jasondev");
  });

  // The destination composes the agent's reorientation notice from what it can
  // verify locally, but it cannot see the machine the session left — and across
  // an account boundary it has no access to it at all. These facts are the ones
  // only the server knows, so they ride the resume command.
  describe("reorientation facts on the resume command", () => {
    const argsOf = (db: any) => JSON.parse(commands(db)[0].args);

    test("a cross-account pull names both users and the machine it came from", async () => {
      const db = fixtures();
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      const a = argsOf(db);
      expect(a.cross_user).toBe(true);
      expect(a.from_user).toBe("Jason");
      expect(a.to_user).toBe("Me");
      expect(a.from_device).toBe("Jason-MacBook");
      expect(a.device_changed).toBe(true);
    });

    test("a same-user pull carries no account facts — nothing changed hands", async () => {
      const db = fixtures({ user_id: ME });
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      const a = argsOf(db);
      expect(a.cross_user).toBeUndefined();
      expect(a.from_user).toBeUndefined();
      expect(a.to_user).toBeUndefined();
      // The machine still changed, so the move itself is still reported.
      expect(a.device_changed).toBe(true);
    });

    test("pulling onto the device it already runs on reports no machine change", async () => {
      const db = fixtures({ user_id: ME, owner_device_id: "mydev" });
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      const a = argsOf(db);
      expect(a.device_changed).toBe(false);
      expect(a.from_device).toBeUndefined();
    });

    test("falls back to email when a user has no display name and shares a team with the one who moves it", async () => {
      const db = fixtures();
      db._tables.team_memberships = [JASON, ME].map((user_id, i) => ({ _id: `tm${i}`, team_id: "team1", user_id }));
      db._tables.users.find((u: any) => u._id === JASON).name = undefined;
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      expect(argsOf(db).from_user).toBe("jason@x.ai");
    });

    test("names a nameless user with no shared team as the neutral word, never by address", async () => {
      const db = fixtures();
      db._tables.users.find((u: any) => u._id === JASON).name = undefined;
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      expect(argsOf(db).from_user).toBe("Teammate");
    });

    test("an unknown source device omits the label rather than inventing one", async () => {
      const db = fixtures({ owner_device_id: "vanished" });
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      const a = argsOf(db);
      expect(a.device_changed).toBe(true);
      expect(a.from_device).toBeUndefined();
    });
  });

  describe("transcript divider", () => {
    test("a box switch inserts a now-running-on notice", async () => {
      const db = fixtures();
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      const notices = switchNotices(db);
      expect(notices).toHaveLength(1);
      expect(notices[0].content.startsWith(MACHINE_SWITCH_NOTICE_PREFIX)).toBe(true);
      expect(notices[0].content).toContain("My-MacBook");
      expect(notices[0].content).toContain("Jason-MacBook");
    });

    test("re-homing onto the same box inserts nothing", async () => {
      const db = fixtures({ user_id: ME, owner_device_id: "mydev" });
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      expect(switchNotices(db)).toHaveLength(0);
    });

    test("a blank session has no divider", async () => {
      const db = fixtures({ user_id: ME, message_count: 0 });
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      expect(switchNotices(db)).toHaveLength(0);
    });
  });
});

// The web/mobile "Run on this device" control calls reassignToDevice for every
// session in the inbox — including ones the caller owns but a teammate runs.
// Those must take the cross-user reparent path instead of failing with "not
// your conversation" (the bug this covers).
describe("performReassignToDevice", () => {
  test("same-user move keeps the plain restamp path — no reparented flag, no account change", async () => {
    const db = fixtures({ user_id: ME });
    const result = await performReassignToDevice({ db }, ME as any, {
      conversation_id: "conv1" as any,
      device_id: "mydev",
    });
    expect(result.cross_user).toBeUndefined();
    expect(conv(db).user_id).toBe(ME);
    expect(conv(db).owner_device_id).toBe("mydev");
    const cmds = commands(db);
    expect(cmds.length).toBe(2);
    expect(JSON.parse(cmds[0].args).reparented).toBeUndefined();
    // The previous owner device still gets a release_session teardown.
    expect(cmds[1].command).toBe("release_session");
    expect(cmds[1].target_device_id).toBe("jasondev");
    const notices = switchNotices(db);
    expect(notices).toHaveLength(1);
    expect(notices[0].content).toContain("My-MacBook");
  });

  test("owner-but-not-runner move delegates to the cross-user reparent", async () => {
    const db = fixtures();
    const result = await performReassignToDevice({ db }, ME as any, {
      conversation_id: "conv1" as any,
      device_id: "mydev",
    });
    expect(result.cross_user).toBe(true);
    expect(conv(db).user_id).toBe(ME); // account followed the device
    expect(conv(db).author_user_id).toBe(JASON);
    expect(conv(db).owner_device_id).toBe("mydev");
    expect(JSON.parse(commands(db)[0].args).reparented).toBe(true);
  });

  test("allow_cross_user false refuses a move that would change the account, and writes nothing", async () => {
    const db = fixtures();
    await expect(performReassignToDevice({ db }, ME as any, {
      conversation_id: "conv1" as any,
      device_id: "mydev",
      allow_cross_user: false,
    })).rejects.toThrow("another account runs this session");
    expect(conv(db).user_id).toBe(JASON);
    expect(commands(db)).toHaveLength(0);
  });

  test("allow_cross_user false still moves a session the caller runs onto their own machine", async () => {
    const db = fixtures({ user_id: ME });
    const result = await performReassignToDevice({ db }, ME as any, {
      conversation_id: "conv1" as any,
      device_id: "mydev",
      allow_cross_user: false,
    });
    expect(result.cross_user).toBeUndefined();
    expect(conv(db).owner_device_id).toBe("mydev");
  });

  test("a teammate's move on a team-visible session delegates to the reparent and succeeds", async () => {
    const db = fixtures({ team_id: "team1", is_private: false, owner_user_id: undefined }, []);
    db._tables.team_memberships = [
      { _id: "tm1", team_id: "team1", user_id: JASON },
      { _id: "tm2", team_id: "team1", user_id: ME },
    ];
    const result = await performReassignToDevice({ db }, ME as any, {
      conversation_id: "conv1" as any,
      device_id: "mydev",
    });
    expect(result.cross_user).toBe(true);
    expect(conv(db).user_id).toBe(ME);
  });

  // The prod bug ("Run on this device" → "not your conversation") was thrown
  // by the MUTATION's own resolution gate, which performReassignToDevice never
  // executes — so drive the real handler (convex-test-free invocation, the
  // calls.test.ts pattern) with an authed ctx.
  test("the reassignToDevice mutation itself accepts a teammate's team-visible session", async () => {
    const db = fixtures({ team_id: "team1", is_private: false, owner_user_id: undefined }, []);
    db._tables.team_memberships = [
      { _id: "tm1", team_id: "team1", user_id: JASON },
      { _id: "tm2", team_id: "team1", user_id: ME },
    ];
    const ctx: any = { db, auth: { getUserIdentity: async () => ({ subject: `${ME}|sess`, tokenIdentifier: "x" }) } };
    const handler = (reassignToDevice as any)._handler ?? (reassignToDevice as any).handler;
    const result = await handler(ctx, { conversation_id: "conv1", device_id: "mydev" });
    expect(result.cross_user).toBe(true);
    expect(conv(db).user_id).toBe(ME);
  });

  test("a stranger (neither runner nor owner) is still rejected", async () => {
    const db = fixtures({}, []);
    db._tables.conversations[0].owner_user_id = undefined;
    db._tables.devices.push({ _id: "d3", user_id: STRANGER, device_id: "strangerdev", label: "S" });
    await expect(
      performReassignToDevice({ db }, STRANGER as any, {
        conversation_id: "conv1" as any,
        device_id: "strangerdev",
      }),
    ).rejects.toThrow(/run or own/);
  });
});

// The resume command must carry the conversation's real agent client so the
// daemon resumes with the right binary. Before the fromConvexAgentType fix, a
// cursor conversation's agent_type collapsed to "claude" here and the daemon
// built `claude --resume` instead of `cursor-agent --resume`.
describe("resume command carries the agent client", () => {
  const agentTypeOf = (db: any) => JSON.parse(commands(db)[0].args).agent_type;

  test("a cursor conversation resumes as cursor, not claude", async () => {
    const db = fixtures({ user_id: ME, agent_type: "cursor" });
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(agentTypeOf(db)).toBe("cursor");
  });

  test("codex and gemini pass through unchanged", async () => {
    const codexDb = fixtures({ user_id: ME, agent_type: "codex" });
    await performReassignToDevice({ db: codexDb }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(agentTypeOf(codexDb)).toBe("codex");

    const geminiDb = fixtures({ user_id: ME, agent_type: "gemini" });
    await performReassignToDevice({ db: geminiDb }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(agentTypeOf(geminiDb)).toBe("gemini");
  });

  test("claude_code and cowork resume as claude", async () => {
    const claudeDb = fixtures({ user_id: ME, agent_type: "claude_code" });
    await performReassignToDevice({ db: claudeDb }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(agentTypeOf(claudeDb)).toBe("claude");

    const coworkDb = fixtures({ user_id: ME, agent_type: "cowork" });
    await performReassignToDevice({ db: coworkDb }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(agentTypeOf(coworkDb)).toBe("claude");
  });

  test("the cross-user reparent path carries cursor through too", async () => {
    const db = fixtures({ agent_type: "cursor" });
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(agentTypeOf(db)).toBe("cursor");
  });
});

// A row parked for the cloud host (cloud_placement "pending") is invisible to
// every daemon until the host places it (canDaemonSeePendingMessage). Moving it
// onto a plain machine must un-park it, or its messages wait forever on a
// laptop that already owns it (jx7801n, 2026-10-04).
describe("moving a parked row off the cloud host un-parks it", () => {
  const parked = { user_id: ME, owner_device_id: "host", cloud_placement: "pending", cloud_placement_token: "tok", cloud_placement_failed_at: 1 };
  const withHost = (db: any) => {
    db._tables.devices.push({ _id: "d9", user_id: ME, device_id: "host", label: "Cloud", is_remote: true, platform: "linux" });
    db._tables.daemon_commands = [{ _id: "cs1", user_id: ME, command: "cloud_spawn", args: JSON.stringify({ conversation_id: "conv1" }), created_at: Date.now() }];
    return db;
  };

  test("reassign onto a laptop clears the park and supersedes the spawn", async () => {
    const db = withHost(fixtures(parked));
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(conv(db).owner_device_id).toBe("mydev");
    expect(conv(db).cloud_placement).toBeUndefined();
    expect(conv(db).cloud_placement_token).toBeUndefined();
    expect(conv(db).cloud_placement_failed_at).toBeUndefined();
    expect(db._tables.daemon_commands.find((c: any) => c._id === "cs1").error).toBe("superseded");
  });

  test("reparent onto a laptop clears the park", async () => {
    const db = withHost(fixtures(parked));
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(conv(db).cloud_placement).toBeUndefined();
  });

  test("reassign onto the host itself keeps the park", async () => {
    const db = withHost(fixtures(parked));
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "host" });
    expect(conv(db).cloud_placement).toBe("pending");
  });
});

// A move kills the agent on the machine it leaves. A turn in progress there
// ended partway and the resume asked nothing of the model, so the session sat
// with the person's messages unanswered (jx74yqy, 2026-10-23). The move now
// queues the continue itself, and only when a turn was running.
describe("a move that stops a turn queues the continue", () => {
  const moveContinues = (db: any) =>
    (db._tables.pending_messages ?? []).filter((m: any) => m.content === MOVE_INTERRUPT_MESSAGE);
  const managed = (agent_status: string) => [
    { _id: "ms1", session_id: "sess1", conversation_id: "conv1", user_id: JASON, agent_status, last_heartbeat: Date.now() },
  ];

  test("reparent of a session mid-turn queues one continue on the moved conversation", async () => {
    const db = fixtures();
    db._tables.managed_sessions = managed("working");
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    const queued = moveContinues(db);
    expect(queued).toHaveLength(1);
    expect(queued[0].conversation_id).toBe("conv1");
    expect(queued[0].status).toBe("pending");
    expect(queued[0].client_id).toStartWith("move-continue-conv1-");
  });

  test("same-user run-on-device of a session mid-turn queues one continue", async () => {
    const db = fixtures({ user_id: ME });
    db._tables.managed_sessions = managed("thinking");
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(moveContinues(db)).toHaveLength(1);
  });

  test("a second move before the first resumed queues no second continue", async () => {
    const db = fixtures({ user_id: ME });
    db._tables.devices.push({ _id: "d4", user_id: ME, device_id: "mydev2", label: "My-Mini" });
    db._tables.managed_sessions = managed("working");
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    // The first continue was queued minutes ago, outside the client_id's minute bucket.
    moveContinues(db)[0].client_id = "move-continue-conv1-1";
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev2" });
    expect(moveContinues(db)).toHaveLength(1);
  });

  test("a session that had finished its turn gets no continue", async () => {
    for (const status of ["idle", "stopped"]) {
      const db = fixtures();
      db._tables.managed_sessions = managed(status);
      await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
      expect(moveContinues(db)).toHaveLength(0);
    }
  });

  test("a resume on the machine already running it is not a move and queues nothing", async () => {
    const db = fixtures({ user_id: ME, owner_device_id: "mydev" });
    db._tables.managed_sessions = managed("working");
    await performReassignToDevice({ db }, ME as any, { conversation_id: "conv1" as any, device_id: "mydev" });
    expect(moveContinues(db)).toHaveLength(0);
  });
});

describe("a cross-account pull of a closed session", () => {
  test("resumes it on the new runner's machine, so the close ends", async () => {
    const db = fixtures({ inbox_dismissed_at: 50, inbox_closed_at: 50 });
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev" });
    expect(conv(db).inbox_dismissed_at).toBeUndefined();
    expect(commands(db).map((c: any) => c.command)).toContain("resume_session");
  });
});

// A machine clones a repository by itself only when it is one the person works with (lib/ownRemote.ts).
describe("the repository a moved session names", () => {
  const THEIRS = "https://github.com/jason/tool.git";
  const MINE = "git@github.com:me/app.git";
  const own = async (over: Record<string, any>, rows: any[] = [], remote_url?: string) => {
    const db = fixtures(over);
    db._tables.conversations.push(...rows);
    await performReparentSessionToDevice({ db }, ME as any, { session_id: "sess1", device_id: "mydev", ...(remote_url ? { remote_url } : {}) });
    return JSON.parse(commands(db)[0].args).git_remote_own;
  };

  test("is mine when I began the session, or have begun one there, however the address is written", async () => {
    expect(await own({ user_id: ME, git_remote_url: MINE })).toBe(true);
    expect(await own({ git_remote_url: "https://github.com/me/app" }, [{ _id: "c2", session_id: "s2", user_id: ME, git_remote_url: MINE }])).toBe(true);
    // Begun on a team machine, under that machine's account.
    expect(await own({ git_remote_url: MINE }, [{ _id: "c2", session_id: "s2", user_id: STRANGER, author_user_id: ME, git_remote_url: MINE }])).toBe(true);
  });

  test("is not mine when it only came with a teammate's session, taken over or forked", async () => {
    expect(await own({ git_remote_url: THEIRS })).toBe(false);
    expect(await own({ user_id: ME, author_user_id: JASON, git_remote_url: THEIRS })).toBe(false);
    const theirs = { _id: "c0", session_id: "s0", user_id: JASON, git_remote_url: THEIRS };
    expect(await own({ user_id: ME, forked_from: "c0", git_remote_url: THEIRS }, [theirs])).toBe(false);
    // A fork of that fork, and an agent switch of it.
    const fork = { _id: "c1", session_id: "s1", user_id: ME, forked_from: "c0", git_remote_url: THEIRS };
    expect(await own({ user_id: ME, forked_from: "c1", git_remote_url: THEIRS }, [theirs, fork])).toBe(false);
    expect(await own({ user_id: ME, parent_message_uuid: "agent-switch", parent_conversation_id: "c1", git_remote_url: THEIRS }, [theirs, fork])).toBe(false);
    // The session it was forked from is gone.
    expect(await own({ user_id: ME, forked_from: "c9", git_remote_url: THEIRS })).toBe(false);
  });

  test("is mine when I name it myself, and a fork of my own session keeps it mine", async () => {
    expect(await own({ git_remote_url: THEIRS }, [], THEIRS)).toBe(true);
    expect(await own({ user_id: ME, forked_from: "c1", git_remote_url: MINE }, [{ _id: "c1", session_id: "s1", user_id: ME, git_remote_url: MINE }])).toBe(true);
  });
});
