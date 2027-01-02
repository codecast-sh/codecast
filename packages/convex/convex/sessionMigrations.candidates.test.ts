import { describe, expect, test } from "bun:test";
import { annotateHeld, collectMigrationCandidates, heldReason, movabilityFacts, performCreateBatch, resolveSelector } from "./sessionMigrations";
import { DOWN_READS } from "./lib/migrationCandidates";
import { makeFakeDb, schemaIndexes } from "./testDb";
import schema from "./schema";

const USER = "users_me" as any;
const LAPTOP = "laptop";

describe("collectMigrationCandidates", () => {
  // A bulk move leaves closed sessions where they are, as it does killed ones:
  // moving one would have to resume it there. They wake on the old machine.
  test("a closed or killed session is not a candidate, by either path", async () => {
    const now = Date.now();
    const closed = { user_id: USER, owner_device_id: LAPTOP, status: "active", inbox_dismissed_at: 5, inbox_closed_at: 5 };
    const conversations = [
      { _id: "conversations_seat", _creationTime: 1, ...closed, standing_role_id: "roles_1" },
      { _id: "conversations_killed", _creationTime: 2, user_id: USER, owner_device_id: LAPTOP, status: "completed", inbox_dismissed_at: 5, inbox_killed_at: 5 },
      { _id: "conversations_open", _creationTime: 3, user_id: USER, owner_device_id: LAPTOP, status: "active" },
      { _id: "conversations_live_closed", _creationTime: 4, ...closed, owner_device_id: "elsewhere" },
    ];
    const managed_sessions = [{ _id: "managed_sessions_1", user_id: USER, conversation_id: "conversations_live_closed", last_heartbeat: now - 30_000 }];
    const ctx = { db: makeFakeDb({ conversations, managed_sessions }) } as any;
    const ids = (await collectMigrationCandidates(ctx, USER, [{ device_id: LAPTOP }])).map((c) => String(c._id));
    expect(ids).toEqual(["conversations_open"]);
  });

  // A machine that spawns workers creates hundreds of conversations a day, so a
  // session started yesterday is past the per-device creation window while it is
  // still running. The resource sheet then had nothing to judge it by.
  test("a live session older than the newest 300 is still a candidate", async () => {
    const now = Date.now();
    const conversations = [
      { _id: "conversations_old", _creationTime: 1, user_id: USER, owner_device_id: LAPTOP, status: "active", agent_type: "claude_code" },
      ...Array.from({ length: 300 }, (_, i) => ({ _id: `conversations_${i}`, _creationTime: 100 + i, user_id: USER, owner_device_id: LAPTOP, status: "active" })),
    ];
    const managed_sessions = [{ _id: "managed_sessions_1", user_id: USER, conversation_id: "conversations_old", last_heartbeat: now - 30_000 }];
    const ctx = { db: makeFakeDb({ conversations, managed_sessions }) } as any;
    const ids = (await collectMigrationCandidates(ctx, USER, [{ device_id: LAPTOP }])).map((c) => String(c._id));
    expect(ids).toContain("conversations_old");
    expect(ids.filter((id) => id === "conversations_old").length).toBe(1);
  });

  // A spawned worker runs its own agent: when it burns the laptop's CPU, moving
  // its parent frees nothing, so it has to be offered on its own.
  test("a subagent with its own live agent is a candidate that moves on its own", async () => {
    const now = Date.now();
    const conversations = [
      { _id: "conversations_parent", _creationTime: 1, user_id: USER, owner_device_id: LAPTOP, status: "active" },
      { _id: "conversations_worker", _creationTime: 2, user_id: USER, owner_device_id: LAPTOP, status: "active", is_subagent: true, parent_conversation_id: "conversations_parent" },
      { _id: "conversations_task", session_id: "agent-a1b2c3", _creationTime: 3, user_id: USER, owner_device_id: LAPTOP, status: "active", is_subagent: true, parent_conversation_id: "conversations_parent" },
    ];
    const managed_sessions = [{ _id: "managed_sessions_1", user_id: USER, conversation_id: "conversations_worker", last_heartbeat: now - 30_000 }];
    const ctx = { db: makeFakeDb({ conversations, managed_sessions, workflow_runs: [] }) } as any;
    const found = await collectMigrationCandidates(ctx, USER, [{ device_id: LAPTOP }]);
    expect(found.map((c) => String(c._id))).toContain("conversations_worker");
    const facts = await movabilityFacts(ctx, USER, conversations);
    const held = Object.fromEntries(conversations.map((c) => [c._id, heldReason(c as any, facts)]));
    expect(held.conversations_worker).toBeNull();
    expect(held.conversations_task).toContain("moves with its parent");
  });

  // An offline machine reports nothing live, and that is when its workers have to be moved off it.
  test("a worker with no live process moves on its own, and one inside its parent's process still does not", () => {
    const nothingLive = { live: new Set<string>(), stepRefs: new Set<string>(), runParents: new Set<string>(), stays: new Map<string, string>() };
    const child = { is_subagent: true, agent_type: "claude_code", parent_conversation_id: "conversations_parent" };
    expect(heldReason({ ...child, _id: "conversations_worker", session_id: "5f0c", runs_in_parent: false }, nothingLive)).toBeNull();
    expect(heldReason({ ...child, _id: "conversations_task", session_id: "agent-a1b2c3" }, nothingLive)).toContain("moves with its parent");
    expect(heldReason({ ...child, _id: "conversations_task", session_id: "5f0d", runs_in_parent: true }, nothingLive)).toContain("moves with its parent");
  });

  // Its workers are then found by their own rows: no heartbeat of theirs is left to find them by.
  test("a bulk move off an offline machine takes the workers that were at work there, with no heartbeat left", async () => {
    const now = Date.now(), HOUR = 3_600_000;
    const HOST = "down-host", UP = "up-host";
    const wentDown = now - 12 * 24 * HOUR;
    const row = (id: string, owner_device_id: string, updated_at: number, more: object = {}) => ({ _id: `conversations_${id}`, _creationTime: 1, session_id: `s-${id}`, user_id: USER, owner_device_id, agent_type: "claude_code", status: "active", updated_at, ...more });
    const worker = { is_subagent: true, runs_in_parent: false, parent_conversation_id: "conversations_lead" };
    const hide = (at: number) => ({ inbox_closed_at: at, inbox_stashed_at: at, inbox_stash_hidden: true });
    const conversations = [
      row("lead", HOST, wentDown),
      row("worker", HOST, wentDown - HOUR, worker),
      row("inside", HOST, wentDown - HOUR, { ...worker, runs_in_parent: true }),
      row("old", HOST, wentDown - 48 * HOUR, worker),
      // Its last word was done; the next one took a new turn after saying so.
      row("done", HOST, wentDown - HOUR, { ...worker, thread_state_status: "done", thread_state_at: wentDown - HOUR, last_turn_at: wentDown - 2 * HOUR }),
      row("verdict", HOST, wentDown - HOUR, { ...worker, settle_verdict: "done", settle_verdict_at: wentDown - HOUR }),
      row("resumed", HOST, wentDown - HOUR, { ...worker, thread_state_status: "done", thread_state_at: wentDown - 3 * HOUR, last_turn_at: wentDown - HOUR, last_turn_origin: "person", settle_verdict: "done", settle_verdict_at: wentDown - 3 * HOUR }),
      // Closed by a person in the middle of a turn, against one born out of sight that nobody closed.
      row("closedMidTurn", HOST, wentDown - HOUR, { ...worker, ...hide(6), started_at: 5 }),
      row("closedLead", HOST, wentDown - HOUR, { ...hide(6), started_at: 5 }),
      row("closedForget", HOST, wentDown - HOUR, { ...worker, ...hide(6), started_at: 5, fire_and_forget: true }),
      row("forget", HOST, wentDown - HOUR, { ...worker, ...hide(5), started_at: 5, fire_and_forget: true }),
      row("killed", HOST, wentDown - HOUR, { ...worker, inbox_killed_at: 5 }),
      // Its machine is up and reports no process for it: it is at rest there.
      row("resting", UP, now - HOUR, worker),
    ];
    const devices = [
      { _id: "devices_1", user_id: USER, device_id: LAPTOP, label: "Mac", last_seen: now },
      { _id: "devices_2", user_id: USER, device_id: HOST, label: "Down", is_remote: true, last_seen: wentDown },
      { _id: "devices_3", user_id: USER, device_id: UP, label: "Up", is_remote: true, last_seen: now },
    ];
    const ctx = { db: makeFakeDb({ conversations, devices, managed_sessions: [], workflow_runs: [], org_template_instances: [], daemon_commands: [], migration_batches: [], session_migrations: [], pending_messages: [] }) } as any;
    const listed = (await collectMigrationCandidates(ctx, USER, devices)).map((c) => String(c._id)).sort();
    const atWork = ["conversations_forget", "conversations_lead", "conversations_resumed", "conversations_worker"];
    expect(listed).toEqual(atWork);
    const moved = async (what: object) => (await performCreateBatch(ctx, USER, { to_device_id: LAPTOP, dry_run: true, ...what }, now)).rows.map((r) => r.conversation_id).sort();
    expect(await moved({ selector: { all: true } })).toEqual(atWork);
    expect(await moved({ selector: { from_device_id: HOST } })).toEqual(atWork);
    const named = ["conversations_done", "conversations_old", "conversations_resting", "conversations_verdict"];
    expect(await moved({ conversation_ids: named })).toEqual(named);
    // A close holds by name too, whichever form it took.
    expect(await moved({ conversation_ids: ["conversations_closedMidTurn", "conversations_closedLead", "conversations_closedForget"] })).toEqual([]);
  });

  // Days later no heartbeat is left either, so when it was last active is all there is to find it by.
  test("a session at work when its machine went down is a candidate past the machine's newest 300, and one past the cap is named", async () => {
    const now = Date.now(), HOUR = 3_600_000, wentDown = now - 12 * 24 * HOUR;
    const row = (id: string, more: object = {}) => ({ _id: `conversations_${id}`, _creationTime: 1, user_id: USER, owner_device_id: "down", status: "active", updated_at: wentDown - HOUR, ...more });
    const worker = { is_subagent: true, runs_in_parent: false };
    const conversations = [
      row("worker", worker),
      row("lead", { updated_at: wentDown - 2 * HOUR }),
      row("inside", { ...worker, runs_in_parent: true }),
      row("done", { ...worker, thread_state_status: "done", thread_state_at: wentDown - HOUR, last_turn_at: wentDown - 2 * HOUR }),
      row("closed", { ...worker, inbox_closed_at: 6, inbox_stashed_at: 6, inbox_stash_hidden: true, started_at: 5 }),
      row("old", { ...worker, updated_at: wentDown - 48 * HOUR }),
      row("elsewhere", { ...worker, owner_device_id: "gone" }),
      ...Array.from({ length: 300 }, (_, i) => row(`n${i}`, { _creationTime: 100 + i, status: "completed" })),
    ];
    const ctx = { db: makeFakeDb({ conversations, managed_sessions: [] }, { indexes: schemaIndexes(schema as any) }) } as any;
    const find = async (opts = {}) => (await collectMigrationCandidates(ctx, USER, [{ device_id: "down", last_seen: wentDown }], opts)).map((c) => [String(c._id), !!c.unchecked]);
    expect(await find()).toEqual([["conversations_worker", false], ["conversations_lead", false]]);
    expect(await find({ cap: 1 })).toEqual([["conversations_worker", false], ["conversations_lead", true]]);
    expect(await find({ only: new Set(["conversations_lead"]) })).toEqual([["conversations_lead", false]]);

    // Another machine's activity uses up none of the reads, whatever it was doing when this one went down.
    const other = Array.from({ length: DOWN_READS + 100 }, (_, i) => row(`o${i}`, { _creationTime: 500 + i, owner_device_id: "busy", updated_at: wentDown }));
    const devices = [{ _id: "devices_1", device_id: "down", label: "Down", last_seen: wentDown }, { _id: "devices_2", device_id: "busy", last_seen: now }];
    const select = async (more: object[], from_device_id: string) => await resolveSelector({ db: makeFakeDb({ conversations: [...conversations, ...more], managed_sessions: [] }, { indexes: schemaIndexes(schema as any) }) } as any, USER, devices, { from_device_id }) as any;
    const beside = await select(other, "down");
    expect(beside.conversations.map((c: any) => c._id)).toEqual(["conversations_worker", "conversations_lead"]);
    expect(beside.unchecked).toEqual([]);

    // A machine that holds more than can be read says so, to a move off it alone.
    const many = Array.from({ length: DOWN_READS }, (_, i) => row(`m${i}`, { _creationTime: 500 + i, updated_at: 1 }));
    expect((await select(many, "down")).unchecked).toEqual([expect.objectContaining({ title: "Older sessions on Down", unchecked: expect.stringContaining("too many sessions") })]);
    expect((await select(many, "busy")).unchecked).toEqual([]);
  });

  // A machine that went down within the day still has their last heartbeats, which count as live.
  // Sessions of its own are listed whatever their age among the newest 300; past those, only what was at work is.
  test("settled and long quiet sessions past the newest 300 of a machine that went down are not moved, nor counted", async () => {
    const now = Date.now(), HOUR = 3_600_000, wentDown = now - 6 * HOUR;
    const row = (id: string, more: object = {}) => ({ _id: `conversations_${id}`, _creationTime: 1, user_id: USER, owner_device_id: "down", status: "active", updated_at: wentDown - HOUR, ...more });
    const newest = Array.from({ length: 300 }, (_, i) => row(`n${i}`, { _creationTime: 1000 + i, status: "completed" }));
    const done = (at: number) => ({ updated_at: at, thread_state_status: "done", thread_state_at: at, last_turn_at: at - HOUR });
    const devices = [{ _id: "devices_1", user_id: USER, device_id: "down", label: "Down", last_seen: wentDown }, { _id: "devices_2", user_id: USER, device_id: "up", label: "Up", is_remote: true, last_seen: now }];
    const at = (rows: object[], managed_sessions: object[] = []) => ({ db: makeFakeDb({ conversations: [row("worker", { is_subagent: true, runs_in_parent: false, session_id: "s-worker", agent_type: "claude_code", project_path: "/src/app" }), ...rows, ...newest], managed_sessions, devices, workflow_runs: [], session_migrations: [] }, { indexes: schemaIndexes(schema as any) }) }) as any;
    const plan = async (ctx: any) => { const r: any = await performCreateBatch(ctx, USER, { selector: { from_device_id: "down" }, to_device_id: "up", dry_run: true }); expect(r.skipped).toEqual([]); return r.rows.map((x: any) => String(x.conversation_id)); };
    const quiet = [row("done_long_ago", done(wentDown - 100 * 24 * HOUR)), row("done_lately", done(wentDown - HOUR)), row("quiet", { updated_at: wentDown - 48 * HOUR })];
    expect(await plan(at(quiet))).toEqual(["conversations_worker"]);
    // 200 of them do not push the batch past its limit.
    expect(await plan(at(Array.from({ length: 200 }, (_, i) => row(`q${i}`, { _creationTime: 2 + i, ...done(wentDown - 100 * 24 * HOUR) }))))).toEqual(["conversations_worker"]);
    // One that is quiet but still has a heartbeat is found by it, once.
    const beat = [{ _id: "managed_sessions_1", user_id: USER, conversation_id: "conversations_quiet", last_heartbeat: now - 30_000 }];
    const ids = (await collectMigrationCandidates(at(quiet, beat), USER, devices)).map((c) => String(c._id));
    expect(ids).toEqual(["conversations_worker", "conversations_quiet"]);
  });

  test("a done or closed worker of a machine that went down an hour ago is not taken by its last heartbeat", async () => {
    const now = Date.now(), wentDown = now - 3_600_000;
    const row = (id: string, more: object = {}) => ({ _id: `conversations_${id}`, _creationTime: 1, user_id: USER, owner_device_id: "down", status: "active", is_subagent: true, runs_in_parent: false, updated_at: wentDown, ...more });
    const conversations = [
      row("working"),
      row("done", { thread_state_status: "done", thread_state_at: wentDown, last_turn_at: wentDown - 1000 }),
      row("closed", { inbox_closed_at: 6, inbox_stashed_at: 6, inbox_stash_hidden: true, started_at: 5 }),
    ];
    // Newer sessions push the workers out of the machine's newest 300.
    const newer = Array.from({ length: 300 }, (_, i) => ({ _id: `conversations_n${i}`, _creationTime: 100 + i, user_id: USER, owner_device_id: "down", status: "completed" }));
    const managed_sessions = conversations.map((c, i) => ({ _id: `managed_sessions_${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: wentDown }));
    for (const more of [[], newer]) {
      const ctx = { db: makeFakeDb({ conversations: [...conversations, ...more], managed_sessions }) } as any;
      const found = await collectMigrationCandidates(ctx, USER, [{ device_id: "down", last_seen: wentDown }]);
      expect(found.map((c) => String(c._id))).toEqual(["conversations_working"]);
    }
  });

  // What a machine switched off on purpose holds stays there, one kept for its records lets its sessions go, and nothing new lands on either.
  test("no session joins a held machine, and none leaves one that is off, live or not, by name or by selector", async () => {
    const now = Date.now();
    const HOST = "kept-host", FREE = "free-host";
    const row = (id: string, owner_device_id: string, more: object = {}) => ({ _id: `conversations_${id}`, _creationTime: 1, session_id: `s-${id}`, user_id: USER, owner_device_id, agent_type: "claude_code", status: "active", ...more });
    const worker = { is_subagent: true, runs_in_parent: false, parent_conversation_id: "conversations_lead" };
    const conversations = [row("lead", HOST), row("live", HOST, worker), row("asleep", HOST, worker), row("free", FREE), row("here", LAPTOP)];
    const world = (reserved_for: string | undefined, last_seen = now) => ({ db: makeFakeDb({
      conversations,
      devices: [
        { _id: "devices_1", user_id: USER, device_id: LAPTOP, label: "Mac", last_seen: now },
        { _id: "devices_2", user_id: USER, device_id: HOST, label: "Kept", is_remote: true, last_seen, reserved_for },
        { _id: "devices_3", user_id: USER, device_id: FREE, label: "Free", is_remote: true, last_seen: now },
      ],
      managed_sessions: ["live", "free"].map((id) => ({ _id: `managed_sessions_${id}`, user_id: USER, conversation_id: `conversations_${id}`, last_heartbeat: now - 1000 })),
      workflow_runs: [], org_template_instances: [], daemon_commands: [], migration_batches: [], session_migrations: [], pending_messages: [],
    }) }) as any;
    const byName = { conversation_ids: conversations.map((c) => c._id) };
    const move = (ctx: any, to_device_id: string, what: object = byName) => performCreateBatch(ctx, USER, { to_device_id, dry_run: true, ...what }, now);
    const moved = (r: Awaited<ReturnType<typeof move>>) => r.rows.map((x) => x.conversation_id).sort();
    const offline = now - 3_600_000;
    for (const [reserved_for, last_seen, why] of [
      ["records, until lifted", now, null], ["records, until lifted", offline, null],
      ["off: account blocked", offline, "Kept is switched off on purpose (reserved as \"off: account blocked\"), so its sessions wait there. The person whose machine it is can lift that"],
      ["off until Friday", offline, "Kept is switched off on purpose (reserved as \"off until Friday\"), so its sessions wait there"],
    ] as const) {
      const kept = world(reserved_for, last_seen);
      const out = await move(kept, LAPTOP);
      if (why === null) expect(moved(out)).toEqual(["conversations_asleep", "conversations_free", "conversations_lead", "conversations_live"]);
      else {
        expect(moved(out)).toEqual(["conversations_free"]);
        for (const id of ["lead", "live", "asleep"]) expect(out.skipped.find((s) => s.conversation_id === `conversations_${id}`)?.reason).toContain(why);
        expect(moved(await move(kept, LAPTOP, { selector: { all: true } }))).toEqual(["conversations_free"]);
      }
      const onto = await move(kept, HOST);
      expect(onto.rows).toEqual([]);
      expect(onto.skipped.find((s) => s.conversation_id === "conversations_here")?.reason).toContain("nothing moves there");
    }
    // Any other reservation, or none, holds nobody, a worker on an offline machine included.
    for (const other of ["Union CI", "Office builds", undefined]) for (const last_seen of [now, offline]) {
      expect(moved(await move(world(other, last_seen), LAPTOP))).toEqual(["conversations_asleep", "conversations_free", "conversations_lead", "conversations_live"]);
      expect(moved(await move(world(other, last_seen), HOST))).toEqual(["conversations_here"]);
    }
  });

  // Every live row is rewritten by its heartbeat every few seconds: a move that reads them all inside its mutation loses to them.
  test("starting the move of one session reads no other session's heartbeat row", async () => {
    const now = Date.now();
    const conversations = Array.from({ length: 40 }, (_, i) => ({
      _id: `conversations_${i}`, _creationTime: i, user_id: USER, session_id: `s${i}`, owner_device_id: "elsewhere", status: "active", agent_type: "claude_code", is_subagent: true, runs_in_parent: true,
    }));
    const managed_sessions = conversations.map((c, i) => ({ _id: `managed_sessions_${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: now - 1000 }));
    const db = makeFakeDb({ conversations, managed_sessions, workflow_runs: [] }, { indexes: schemaIndexes(schema as any) });
    const indexes: string[] = [];
    const ctx = { db: { ...db, get: (id: any) => db.get(id), query: (table: any) => {
      const q: any = db.query(table);
      return table !== "managed_sessions" ? q : { withIndex: (name: string, fn: any) => { indexes.push(name); return q.withIndex(name, fn); } };
    } } } as any;
    const facts = await movabilityFacts(ctx, USER, [conversations[7]]);
    expect(indexes).toEqual(["by_conversation_id"]);
    expect(heldReason(conversations[7] as any, facts)).toBeNull();

    // An agent that stopped beating is not live, so one that ran inside its parent's process rides with it again.
    managed_sessions[7].last_heartbeat = now - 24 * 60 * 60_000;
    const later = await movabilityFacts({ db: makeFakeDb({ conversations, managed_sessions, workflow_runs: [] }) } as any, USER, [conversations[7]]);
    expect(heldReason(conversations[7] as any, later)).toContain("moves with its parent");
  });

  // The runner watches a step through a local handle; a moved step reads as a dead station.
  // The runs are read by key from the steps' own conversations, never by scanning the account's live runs.
  test("a running workflow step stays, named by short id, by session id or by its run's conversation", async () => {
    const now = Date.now();
    const conversations = [
      // Nested under a person's session that launched the run: the run names it by short id.
      { _id: "jx78540bjtf69k6dyr4kk9ayk58geqyz", user_id: USER, owner_device_id: LAPTOP, status: "active", is_subagent: true, parent_conversation_id: "conversations_person" },
      { _id: "conversations_tmuxstep", user_id: USER, owner_device_id: LAPTOP, status: "active", is_subagent: true, parent_conversation_id: "conversations_line" },
      // Reported by its session id, so the runner linked it to the run.
      { _id: "conversations_linked", session_id: "wf-review-cd34", workflow_run_id: "workflow_runs_3", user_id: USER, owner_device_id: LAPTOP, status: "active" },
    ];
    const parents = [
      { _id: "conversations_person", user_id: USER, status: "active", workflow_run_id: "workflow_runs_1" },
      { _id: "conversations_line", user_id: USER, status: "active", workflow_run_id: "workflow_runs_2", is_workflow_primary: true },
    ];
    const managed_sessions = conversations.map((c, i) => ({ _id: `managed_sessions_${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: now - 1000 }));
    const workflow_runs = [
      { _id: "workflow_runs_1", user_id: USER, status: "running", node_statuses: [{ node_id: "implement", status: "running", session_id: "jx78540" }] },
      { _id: "workflow_runs_2", user_id: USER, status: "running", primary_conversation_id: "conversations_line", node_statuses: [{ node_id: "review", status: "running", session_id: "wf-review-ab12" }] },
      { _id: "workflow_runs_3", user_id: USER, status: "paused", node_statuses: [{ node_id: "review", status: "running", session_id: "wf-review-cd34" }] },
    ];
    const ctx = { db: makeFakeDb({ conversations: [...conversations, ...parents], managed_sessions, workflow_runs }) } as any;
    const facts = await movabilityFacts(ctx, USER, conversations);
    for (const c of conversations) expect(heldReason(c as any, facts)).toContain("workflow step");
    // An ended run, or another account's, holds nothing.
    workflow_runs[0].status = "completed";
    workflow_runs[2].user_id = "users_other";
    const after = await movabilityFacts(ctx, USER, conversations);
    expect(heldReason(conversations[0] as any, after) ?? "").not.toContain("workflow step");
    expect(heldReason(conversations[2] as any, after)).toBeNull();
  });

  // A person's session launches run A, then run B: its pointer names B. B ends while A's station still runs.
  test("a step of an older run launched from a person's session stays after the session's newer run ends", async () => {
    const now = Date.now();
    const conversations = [
      { _id: "jx7aaaabjtf69k6dyr4kk9ayk58geqyz", _creationTime: 1, user_id: USER, owner_device_id: LAPTOP, status: "active", is_subagent: true, parent_conversation_id: "conversations_person" },
    ];
    const person = { _id: "conversations_person", _creationTime: 0, user_id: USER, status: "active", workflow_run_id: "workflow_runs_b" };
    const managed_sessions = [{ _id: "managed_sessions_0", user_id: USER, conversation_id: conversations[0]._id, last_heartbeat: now - 1000 }];
    const workflow_runs = [
      { _id: "workflow_runs_a", _creationTime: 1, user_id: USER, status: "running", primary_conversation_id: "conversations_person", node_statuses: [{ node_id: "implement", status: "running", session_id: "jx7aaaa" }] },
      { _id: "workflow_runs_b", _creationTime: 2, user_id: USER, status: "completed", primary_conversation_id: "conversations_person", node_statuses: [] },
    ];
    const ctx = { db: makeFakeDb({ conversations: [...conversations, person], managed_sessions, workflow_runs }, { indexes: schemaIndexes(schema as any) }) } as any;
    const facts = await movabilityFacts(ctx, USER, conversations);
    expect(heldReason(conversations[0] as any, facts)).toContain("workflow step");
  });

  // Convex also stops a query that runs too long: looked up one after another, a busy person's list took 12 to 16 seconds.
  test("the lookups for many live workers are asked together, and none for sessions on a machine nothing leaves", async () => {
    const now = Date.now();
    const worker = (i: number, owner: string) => ({ _id: `${owner}_${i}`, _creationTime: i, user_id: USER, owner_device_id: owner, is_subagent: true, status: "active", updated_at: now, parent_conversation_id: `parent_${owner}_${i}`, workflow_run_id: `run_${owner}_${i}` });
    const conversations = [...Array.from({ length: 200 }, (_, i) => worker(i, "elsewhere")), ...Array.from({ length: 20 }, (_, i) => worker(i, "kept"))];
    const managed_sessions = conversations.map((c, i) => ({ _id: `m${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: now }));
    const devices = [{ _id: "d", user_id: USER, device_id: "kept", reserved_for: "off: account blocked", last_seen: now }];
    const db = makeFakeDb({ conversations, managed_sessions, devices, workflow_runs: [] }) as any;
    let rounds = 0, open = false;
    const asked: string[] = [];
    const ctx = { db: { query: (t: any) => db.query(t), get: async (id: any) => {
      asked.push(String(id));
      if (!open) { open = true; rounds++; setTimeout(() => { open = false; }, 0); }
      await new Promise((r) => setTimeout(r, 1));
      return db.get(id);
    } } } as any;
    const found = await annotateHeld(ctx, USER, await collectMigrationCandidates(ctx, USER, []));
    expect(found.length).toBe(220);
    expect(rounds).toBeLessThan(10);
    expect(asked.filter((id) => /^(parent|run)_kept/.test(id))).toEqual([]);
    expect(new Set(found.filter((c: any) => c.owner_device_id === "kept").map((c) => c.held?.includes("switched off on purpose")))).toEqual(new Set([true]));
  });

  // Convex fails a query past 4,096 calls, and every live worker cost several.
  test("thousands of live sessions stay under the call limit, running ones movable and unread ones named", async () => {
    const now = Date.now();
    const COUNT = 5_000;
    const conversations = Array.from({ length: COUNT }, (_, i) => ({
      _id: `conversations_${i}`, _creationTime: i, user_id: USER, owner_device_id: "elsewhere", status: "active",
      is_subagent: true, parent_conversation_id: `conversations_parent${i}`, workflow_run_id: `workflow_runs_${i}`, standing_role_id: "org_roles_1",
    }));
    const managed_sessions = conversations.map((c, i) => ({
      _id: `managed_sessions_${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: now - 1000,
      ...(i < 10 ? { agent_status: "working" } : { agent_status: "hibernated", hibernated_at: now - i }),
    }));
    const db = makeFakeDb({ conversations, managed_sessions, workflow_runs: [], org_template_instances: [] });
    let calls = 0;
    const ctx = { db: { get: (id: any) => { calls++; return db.get(id); }, query: (t: any) => { calls++; return db.query(t); } } } as any;
    const found = await annotateHeld(ctx, USER, await collectMigrationCandidates(ctx, USER, [{ device_id: LAPTOP }]));
    expect(calls).toBeLessThan(3_000);
    const held = new Map(found.map((c: any) => [c._id, c.held]));
    for (let i = 0; i < 10; i++) expect(held.get(`conversations_${i}`)).toBeNull();
    expect(held.size).toBe(COUNT);
    expect(held.get("conversations_4999")).toContain("too many live sessions");
  });

  // The cap comes before the selector's match, so what it leaves out is said.
  test("a selector finds sessions past the page's cap, narrows by label first, and names any it could not check", async () => {
    const now = Date.now();
    const world = (count: number) => {
      const conversations = Array.from({ length: count }, (_, i) => ({
        _id: `conversations_${i}`, _creationTime: i, user_id: USER, owner_device_id: "elsewhere", status: "active", project_path: i >= count - 100 ? "/src/target" : "/src/other",
      }));
      const managed_sessions = conversations.map((c, i) => ({ _id: `managed_sessions_${i}`, user_id: USER, conversation_id: c._id, last_heartbeat: now - 1000, agent_status: "hibernated", hibernated_at: now - i }));
      return { db: makeFakeDb({ conversations, managed_sessions, workflow_runs: [], devices: [{ _id: "devices_1", user_id: USER, device_id: LAPTOP, last_seen: now }] }) } as any;
    };
    const devices = [{ device_id: LAPTOP }];
    const found = await resolveSelector(world(700), USER, devices, { project: "target" }) as any;
    expect(found.conversations).toHaveLength(100);
    expect(found.unchecked).toEqual([]);

    const last = await collectMigrationCandidates(world(5_000), USER, devices, { only: new Set(["conversations_4999"]) });
    expect(last.map((c) => c.project_path)).toEqual(["/src/target"]);

    const batch = await performCreateBatch(world(1_600), USER, { selector: { project: "target" }, to_device_id: LAPTOP, dry_run: true });
    expect(batch.skipped).toHaveLength(100);
    expect(batch.skipped.every((s) => s.reason.includes("too many live sessions"))).toBe(true);
  });
});
