import { describe, expect, test } from "bun:test";
import {
  whileReporting,
  SharedTreeLedger,
  WAIT_FOR_STATUSES,
  migrateRow,
  runBatch,
  type BeginResult,
  type RunnerBatch,
  type RunnerIo,
  type RunnerRow,
} from "./runner.js";
import { HostCannotStart, HostGone } from "../hosts/providers/ec2Start.js";

// The runner's sequencing against a scripted world: what it asks for, in what
// order, and what it tells the server at every step. No SSH, no git, no clock.

type Call = [string, ...unknown[]];
/** The stages a move to the cloud reports before the stop. */
const PREPARING = /^(rehearsing the move|checking )/;

function row(over: Partial<RunnerRow> = {}): RunnerRow {
  return {
    migration_id: "m1", conversation_id: "c1", session_id: "s1", title: "A", short_id: "aaaaaaa",
    direction: "to_cloud", from_device_id: "laptop", to_device_id: "box", status: "queued", position: 0,
    source_path: null, destination_path: null, ...over,
  };
}

function facts(over: Partial<Extract<BeginResult, { ok: true }>> = {}): Extract<BeginResult, { ok: true }> {
  return {
    ok: true, conversation_id: "c1", session_id: "s1", direction: "to_cloud", owner_device_id: "laptop",
    owner_is_remote: false, owner_online: true, owner_label: "MacBook", to_device_id: "box", to_label: "Linux box",
    project_path: "/Users/me/src/repo/.codecast/worktrees/a", git_root: "/Users/me/src/repo", git_remote_url: null,
    worktree_name: "a", worktree_branch: "feat", agent_status: null, title: "A", ...over,
  };
}

/**
 * A world with a clock that only advances when the runner sleeps, a queue of
 * agent statuses the idle poll walks through, and scripted command results.
 */
function world(opts: {
  batch?: Partial<RunnerBatch>;
  rows?: RunnerRow[];
  begin?: Record<string, BeginResult>;
  statuses?: string[];
  quiesceResults?: Array<{ quiesced: boolean; reason?: string; had_pane?: boolean; status?: string | null; outside?: Array<{ pid: number; name: string; via?: string }> } | { error: string }>;
  resumeError?: string | null;
  resumeNeverExecutes?: boolean;
  /** The destination took the resume and has not answered. */
  resumeClaimed?: boolean;
  /** The queue closed the resume at its TTL. */
  resumeExpired?: boolean;
  /** What the server says the row is, when it differs from what the runner said. */
  confirmed?: { status: string; error?: string };
  transferError?: string;
  hostLoginGap?: string;
  hostCastGap?: string;
  hostRoom?: { refuse?: string; small?: string };
  rehearsalBlockers?: string[];
  rehearsalMissing?: string[];
  cancelAfterPolls?: number;
  /** Cancel lands after the last poll: the server refuses the stop. */
  cancelAtStop?: boolean;
  /** Cancel lands while the cloud host is being woken: the server refuses the handoff. */
  cancelAtHandoff?: boolean;
  /** The stop is refused for another reason. */
  stopError?: string;
  /** The person presses Move now: from this poll on the batch waits no longer. */
  moveNowAfterPolls?: number;
  deviceOnline?: boolean;
  prepareHostError?: Error;
  /** A machine of the move is held from the moment this says so. */
  heldWhen?: (did: string[]) => boolean;
}) {
  const calls: Call[] = [];
  let now = 1_000_000;
  const statuses = [...(opts.statuses ?? [])];
  const quiesce = [...(opts.quiesceResults ?? [{ quiesced: true }])];
  const commands = new Map<string, { claimed_at?: number | null; executed_at: number | null; result: string | null; error: string | null }>();
  let commandSeq = 0;
  let polls = 0;
  let cancelledAtStop = false;
  const HELD = "Linux box is kept for its records";
  const held = () => (opts.heldWhen?.(calls.map((c) => c[0])) ? HELD : null);
  const rows = opts.rows ?? [row()];
  const batch: RunnerBatch = { batch_id: "mg-test", to_device_id: "box", cancelled_at: null, wait_for_idle_ms: 10 * 60_000, concurrency: 1, rows, ...(opts.batch ?? {}) };
  const io: RunnerIo = {
    now: () => now,
    sleep: async (ms) => { now += ms; calls.push(["sleep", ms]); },
    log: (line) => { calls.push(["log", line]); },
    deviceId: () => "laptop",
    loadBatch: async () => batch,
    begin: async (id) => { calls.push(["begin", id]); return opts.begin?.[id] ?? facts({ agent_status: statuses.shift() ?? null }); },
    facts: async (id) => {
      calls.push(["facts", id]);
      polls++;
      return { status: "waiting_idle", batch_cancelled: cancelledAtStop || (opts.cancelAfterPolls !== undefined && polls >= opts.cancelAfterPolls), ...(opts.moveNowAfterPolls !== undefined && polls >= opts.moveNowAfterPolls ? { wait_for_idle_ms: 0, interrupt_on_timeout: true } : {}), owner_device_id: "laptop", owner_online: true, agent_status: statuses.length ? statuses.shift()! : null, fenced: true, held: held() };
    },
    hold: async () => held(),
    report: async (id, patch) => { calls.push(["report", id, patch.status, patch.stage]); },
    enqueueQuiesce: async (id, mode) => {
      if (held()) throw new Error(held()!); // as the server does
      calls.push(["quiesce", id, mode]);
      if (opts.stopError) throw new Error(opts.stopError);
      if (opts.cancelAtStop) { cancelledAtStop = true; throw new Error("This move was cancelled before the session stopped"); }
      const cmdId = `q${++commandSeq}`;
      const r = quiesce.shift() ?? { quiesced: true };
      commands.set(cmdId, "error" in r ? { executed_at: now + 1, result: null, error: r.error } : { executed_at: now + 1, result: JSON.stringify(r), error: null });
      return { command_id: cmdId, target_device_id: "laptop" };
    },
    commandStatus: async (cmdId) => { calls.push(["commandStatus", cmdId]); return commands.get(cmdId) ?? null; },
    finish: async (id, args) => {
      calls.push(["finish", id, args]);
      const cmdId = `r${++commandSeq}`;
      commands.set(cmdId, opts.resumeNeverExecutes ? { claimed_at: opts.resumeClaimed ? now + 1 : null, executed_at: opts.resumeExpired ? now + 1 : null, result: null, error: opts.resumeExpired ? "expired_ttl" : null } : { executed_at: now + 1, result: "{}", error: opts.resumeError ?? null });
      return { ok: true, resume_command_id: cmdId };
    },
    resumeWithoutSource: async (id, reason) => {
      calls.push(["resumeWithoutSource", id, reason]);
      if (opts.cancelAtHandoff) { cancelledAtStop = true; return { ok: false, reason: "This move was cancelled before the session moved" }; }
      const cmdId = `r${++commandSeq}`;
      commands.set(cmdId, { executed_at: now + 1, result: "{}", error: opts.resumeError ?? null });
      return { ok: true, resume_command_id: cmdId };
    },
    confirm: async (id, ok, detail) => { calls.push(["confirm", id, ok, detail?.error ?? detail?.stage]); return opts.confirmed ?? { status: ok ? "done" : "failed", error: detail?.error }; },
    fail: async (id, error, cancelled, restore) => { calls.push(["fail", id, error, !!cancelled]); if (restore) calls.push(["restore", id]); },
    sendNotice: async (convId, text) => { calls.push(["notice", convId, text]); },
    deviceOnline: async (d) => { calls.push(["deviceOnline", d]); return opts.deviceOnline ?? true; },
    prepareHost: async (d) => { calls.push(["prepareHost", d]); if (opts.prepareHostError) throw opts.prepareHostError; },
    hostLoginGap: async () => opts.hostLoginGap ?? null,
    hostCastGap: async () => opts.hostCastGap ?? null,
    hostRoom: async () => opts.hostRoom ?? {},
    rehearse: async (f, bring) => {
      calls.push(["rehearse", bring]);
      return { session_id: f.session_id, destination_id: f.to_device_id, at: now, blockers: opts.rehearsalBlockers ?? [], transfer: { method: "git" }, missing: (opts.rehearsalMissing ?? []).map((p) => ({ path: p, kind: "folder", writes: 1, uses: 0 })), services: [], tools: { missing: [], installs: [] }, machine: [] };
    },
    transferToCloud: async (f, o) => {
      calls.push(["transferToCloud", f.session_id, o.skipTree, o.pushedHead]);
      if (o.bring.length) calls.push(["bring", o.bring]);
      if (opts.transferError) throw new Error(opts.transferError);
      return { destinationPath: `/home/ubuntu/work/${f.worktree_name}`, gitRoot: `/home/ubuntu/work/${f.worktree_name}`, sourcePath: f.project_path!, verification: "heads match", localCwd: f.project_path!, ...(o.skipTree ? {} : { pushedHead: `snap-${f.session_id}` }) };
    },
    transferToLocal: async (f, o) => {
      calls.push(["transferToLocal", f.session_id]);
      if (o?.leaveFiles) calls.push(["leaveFiles"]);
      if (opts.transferError) throw new Error(opts.transferError);
      return { destinationPath: `/Users/me/src/repo/.codecast/worktrees/${f.worktree_name}`, sourcePath: f.project_path!, verification: "pulled" };
    },
    notice: (_f, _t, stopped, rehearsal) => { calls.push(["noticeFacts", stopped]); if (rehearsal?.missing.length) calls.push(["noticeMissing", rehearsal.missing.map((m) => m.path)]); return "you moved"; },
  };
  // The rehearsal and its stage line run on every move to the cloud; the tests that care about it look for them by name.
  /** The read of Cancel right before the stop, which every move to the cloud makes; the others are polls of the wait. */
  const beforeStop = (i: number) => calls[i][0] === "facts" && calls[i - 1]?.[0] === "rehearse";
  const polled = () => calls.filter((c, i) => c[0] === "facts" && !beforeStop(i)).length;
  const kinds = () => calls.filter((c, i) => !["log", "sleep", "commandStatus", "noticeFacts", "noticeMissing", "rehearse", "bring"].includes(c[0] as string) && !(c[0] === "report" && PREPARING.test(String(c[3]))) && !beforeStop(i)).map((c) => c[0]);
  return { io, batch, calls, kinds, polled, clock: () => now };
}

describe("migrateRow: a machine put on hold after the move began", () => {
  const away = () => row();
  const home = () => row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" });
  const homeFacts = (agent_status: string | null) => ({ m1: facts({ direction: "to_local", owner_device_id: "box", owner_is_remote: true, owner_label: "Linux box", to_device_id: "laptop", to_label: "MacBook", agent_status }) });
  const run = async (r: RunnerRow, o: Parameters<typeof world>[0]) => {
    const w = world({ rows: [r], ...(r.direction === "to_local" ? { begin: homeFacts(o.statuses?.[0] ?? null) } : {}), ...o });
    const out = await migrateRow(w.io, w.batch, r, new SharedTreeLedger());
    expect(out).toMatchObject({ outcome: "failed", detail: expect.stringContaining("kept for its records") });
    return w.calls.map((c) => c[0]);
  };

  for (const [name, make] of [["to the cloud", away], ["back home", home]] as const) {
    test(`${name}: during the wait for the turn, it ends at the next look, with nothing stopped or copied`, async () => {
      const did = await run(make(), { statuses: ["working", "working", "working", "working"], heldWhen: (d) => d.filter((k) => k === "facts").length >= 2 });
      expect(did.filter((k) => k === "facts")).toHaveLength(2);
      for (const k of ["quiesce", "transferToCloud", "transferToLocal", "finish", "restore"]) expect(did).not.toContain(k);
      // A move back wakes its host as the wait begins, before the hold; nothing is woken after it.
      expect(did.lastIndexOf("prepareHost")).toBeLessThan(did.indexOf("facts"));
    });

    test(`${name}: as the turn ends, no host is woken for it`, async () => {
      const did = await run(make(), { statuses: ["idle"], heldWhen: (d) => d.includes("begin") });
      for (const k of ["prepareHost", "rehearse", "quiesce", "transferToCloud", "transferToLocal"]) expect(did).not.toContain(k);
    });

    test(`${name}: once the agent is stopped, nothing is copied and it starts again where it was`, async () => {
      const did = await run(make(), { statuses: ["idle"], quiesceResults: [{ quiesced: true, had_pane: true }], heldWhen: (d) => d.includes("quiesce") });
      for (const k of ["transferToCloud", "transferToLocal", "finish"]) expect(did).not.toContain(k);
      expect(did).toContain("restore");
    });
  }

  test("while the host wakes after the stop, nothing is copied", async () => {
    const did = await run(away(), { statuses: ["idle"], heldWhen: (d) => d.includes("deviceOnline") });
    expect(did).toContain("quiesce");
    expect(did).not.toContain("transferToCloud");
  });
});

describe("migrateRow — a session to the cloud", () => {
  test("idle session: fence, stop, wake host, push, flip, notice, confirm", async () => {
    const w = world({ statuses: ["idle"] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.kinds()).toEqual([
      "begin", "quiesce", "report", "prepareHost", "deviceOnline", "report", "transferToCloud", "report", "finish", "notice", "confirm",
    ]);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "idle"]);
    expect(w.calls.find((c) => c[0] === "transferToCloud")).toEqual(["transferToCloud", "s1", false, undefined]);
    expect(w.calls.find((c) => c[0] === "finish")).toEqual(["finish", "m1", {
      project_path: "/home/ubuntu/work/a", git_root: "/home/ubuntu/work/a", verification: "heads match", source_path: "/Users/me/src/repo/.codecast/worktrees/a",
    }]);
    expect(w.calls.find((c) => c[0] === "confirm")).toEqual(["confirm", "m1", true, "running on Linux box"]);
    expect(w.calls.some((c) => c[0] === "fail")).toBe(false);
  });

  test("what the source's quiesce names outside the agent's tree reaches the destination's notice", async () => {
    const outside = [{ pid: 7, name: "ffmpeg", via: "background" }, { pid: 8, name: "bun", via: "tmux" }];
    const w = world({ statuses: ["idle"], quiesceResults: [{ quiesced: true, had_pane: true, outside }] });
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "noticeFacts")).toEqual(["noticeFacts", outside]);
  });

  test("siblings from one folder: the first pushes, the second skips the tree and verifies against the first one's snapshot", async () => {
    const w = world({ begin: { m1: facts(), m2: facts({ session_id: "s2", conversation_id: "c2" }) } });
    const ledger = new SharedTreeLedger();
    const [a, b] = await Promise.all([migrateRow(w.io, w.batch, row(), ledger), migrateRow(w.io, w.batch, row({ migration_id: "m2", conversation_id: "c2", session_id: "s2" }), ledger)]);
    expect([a.outcome, b.outcome]).toEqual(["done", "done"]);
    expect(w.calls.filter((c) => c[0] === "transferToCloud")).toEqual([["transferToCloud", "s1", false, undefined], ["transferToCloud", "s2", true, "snap-s1"]]);
  });

  test("a sibling whose push failed hands the push to the next one instead of letting it skip the tree", async () => {
    const ledger = new SharedTreeLedger();
    expect(ledger.claim("k")).toBe(true);
    const waiting = ledger.awaitPushed("k");
    ledger.release("k");
    expect(await waiting).toEqual({ pushed: false });
    expect(ledger.claim("k")).toBe(true);
    ledger.settle("k", "snap");
    expect(await ledger.awaitPushed("k")).toEqual({ pushed: true, head: "snap" });
  });

  test("a running session stopped for a move that then fails is restarted where it is; one that was not running is left alone", async () => {
    const stopped = world({ quiesceResults: [{ quiesced: true, had_pane: true }], transferError: "push refused" });
    expect((await migrateRow(stopped.io, stopped.batch, row(), new SharedTreeLedger())).outcome).toBe("failed");
    expect(stopped.calls.filter((c) => c[0] === "restore")).toEqual([["restore", "m1"]]);
    const parked = world({ quiesceResults: [{ quiesced: true, had_pane: false }], transferError: "push refused" });
    await migrateRow(parked.io, parked.batch, row(), new SharedTreeLedger());
    expect(parked.calls.some((c) => c[0] === "restore")).toBe(false);
  });

  test("mid-turn session: waits, polling, until the turn ends — then stops it gently", async () => {
    const w = world({ statuses: ["working", "working", "thinking", "idle"] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    const waits = w.calls.filter((c) => c[0] === "report" && c[2] === "waiting_idle" && !PREPARING.test(String(c[3])));
    // Said once per change, not once per poll.
    expect(waits).toHaveLength(2);
    expect(String(waits[0][3])).toContain("waiting for the current turn to finish (working");
    expect(w.polled()).toBe(3);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "idle"]);
    // The fence went up BEFORE the wait: begin precedes every facts poll.
    expect(w.kinds().indexOf("begin")).toBeLessThan(w.kinds().indexOf("facts"));
  });

  test("past the idle window the turn is interrupted, and the confirmation says so", async () => {
    const w = world({ batch: { wait_for_idle_ms: 12_000 }, statuses: Array(10).fill("working") });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "force"]);
    expect(w.calls.find((c) => c[0] === "confirm")?.[3]).toContain("interrupted");
    // Bounded: only as many polls as the window allows (2s cadence into 12s).
    expect(w.polled()).toBeLessThanOrEqual(6);
  });

  test("Move now ends the wait at the next poll, on a move that would otherwise never interrupt too", async () => {
    for (const interrupt_on_timeout of [true, false]) {
      const w = world({ batch: { interrupt_on_timeout }, statuses: Array(50).fill("working"), moveNowAfterPolls: 2 });
      const started = w.clock();
      expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
      expect(w.polled()).toBe(2);
      expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "force"]);
      expect(w.clock() - started).toBeLessThan(10_000);
    }
  });

  test("Cancel is honoured while a turn that raced the stop is waited out", async () => {
    const w = world({ statuses: ["idle"], quiesceResults: Array(5).fill({ quiesced: false, reason: "status-working" }), cancelAfterPolls: 2 });
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("cancelled");
    expect(w.calls.filter((c) => c[0] === "quiesce")).toHaveLength(1);
  });

  test("a move home readies the host while the turn finishes, and says which part it copies", async () => {
    const begin = { m1: facts({ direction: "to_local", owner_device_id: "box", owner_is_remote: true, to_device_id: "laptop", to_label: "MacBook", agent_status: "working" }) };
    const w = world({ begin, statuses: ["working", "idle"] });
    const pull = w.io.transferToLocal;
    w.io.transferToLocal = async (f, o) => { await o?.say?.("copying the conversation"); return pull(f, o); };
    expect((await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.kinds().indexOf("prepareHost")).toBeLessThan(w.kinds().indexOf("facts"));
    expect(w.calls.filter((c) => c[0] === "report" && c[2] === "transferring").map((c) => c[3])).toEqual(["finding its folder here", "copying the conversation"]);
  });

  test("a resource offload timeout leaves the live turn and its files untouched", async () => {
    const w = world({ batch: { wait_for_idle_ms: 12_000, interrupt_on_timeout: false }, statuses: Array(10).fill("working") });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.kinds()).not.toContain("quiesce");
    expect(w.kinds()).not.toContain("transferToCloud");
    expect(w.calls.find(c => c[0] === "fail")?.join(" ")).toContain("left running");
  });

  test("a turn racing the safe offload stop is never force-stopped", async () => {
    const w = world({ batch: { wait_for_idle_ms: 0, interrupt_on_timeout: false }, statuses: ["idle"], quiesceResults: [{ quiesced: false, reason: "working" }] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.filter(c => c[0] === "quiesce")).toEqual([["quiesce", "m1", "idle"]]);
    expect(w.kinds()).not.toContain("transferToCloud");
  });

  test("wait window of zero interrupts at once", async () => {
    const w = world({ batch: { wait_for_idle_ms: 0 }, statuses: ["working"] });
    await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(w.polled()).toBe(0);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "force"]);
  });

  test("the server is told whether the stop cut a turn, by what the source read, and nothing when it read none", async () => {
    const told = async (opts: Parameters<typeof world>[0]) => {
      const w = world(opts);
      expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
      return (w.calls.find((c) => c[0] === "finish")![2] as { interrupted?: boolean }).interrupted;
    };
    expect(await told({ statuses: ["idle"], quiesceResults: [{ quiesced: true, status: "dormant" }] })).toBe(false);
    const forced = { batch: { wait_for_idle_ms: 0 }, statuses: ["working"] };
    expect(await told({ ...forced, quiesceResults: [{ quiesced: true, status: "working" }] })).toBe(true);
    // The server's row said working; the turn had ended by the time of the stop.
    expect(await told({ ...forced, quiesceResults: [{ quiesced: true, status: "idle" }] })).toBe(false);
    expect(await told({ statuses: ["idle"], quiesceResults: [{ quiesced: true, status: null }] })).toBeUndefined();
  });

  test("a permission prompt is not waited on — the answer could never arrive through the fence", async () => {
    const w = world({ statuses: ["permission_blocked"] });
    await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(w.polled()).toBe(0);
    expect(w.calls.find((c) => c[0] === "quiesce")).toEqual(["quiesce", "m1", "idle"]);
    expect(WAIT_FOR_STATUSES.has("permission_blocked")).toBe(false);
    expect(WAIT_FOR_STATUSES.has("working")).toBe(true);
  });

  test("a turn that starts between the check and the stop is waited out, then stopped", async () => {
    const w = world({ statuses: ["idle"], quiesceResults: [{ quiesced: false, reason: "status-working" }, { quiesced: true }] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual(["idle", "idle"]);
    expect(w.calls.some((c) => c[0] === "report" && String(c[3]).includes("one started just now"))).toBe(true);
  });

  test("a turn that starts before the stop keeps the whole wait: never cut early, and the source is not asked again while it runs", async () => {
    const wait = 60 * 60_000;
    const w = world({ batch: { wait_for_idle_ms: wait }, statuses: ["idle", "idle", ...Array(5000).fill("working")], quiesceResults: [{ quiesced: false, reason: "status-working" }, { quiesced: true }] });
    const started = w.clock();
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual(["idle", "force"]);
    expect(w.clock() - started).toBeGreaterThanOrEqual(wait);
  });

  test("a move that never cuts a turn waits a racing turn out, then gives up at its deadline", async () => {
    const w = world({ batch: { wait_for_idle_ms: 20 * 60_000, interrupt_on_timeout: false }, statuses: ["idle", "idle", ...Array(5000).fill("working")], quiesceResults: Array(5).fill({ quiesced: false, reason: "status-working" }) });
    const started = w.clock();
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).detail).toContain("started another turn");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual(["idle"]);
    expect(w.clock() - started).toBeGreaterThanOrEqual(20 * 60_000);
  });

  test("Move now cuts a turn that raced the stop at the next poll", async () => {
    const w = world({ batch: { interrupt_on_timeout: false }, statuses: ["idle", "idle", ...Array(50).fill("working")], quiesceResults: [{ quiesced: false, reason: "status-working" }, { quiesced: true }], moveNowAfterPolls: 4 });
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual(["idle", "force"]);
    expect(w.polled()).toBe(3);
  });

  test("a refusal no status explains is asked about again after a pause, not at every poll", async () => {
    const w = world({ statuses: ["idle"], quiesceResults: [{ quiesced: false, reason: "status-working" }, { quiesced: false, reason: "status-working" }, { quiesced: true }] });
    const started = w.clock();
    expect((await migrateRow(w.io, w.batch, row(), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.calls.filter((c) => c[0] === "quiesce").map((c) => c[2])).toEqual(["idle", "idle", "idle"]);
    expect(w.clock() - started).toBeGreaterThanOrEqual(30_000);
  });

  test("the stop command dying in the queue fails the row before anything is transferred", async () => {
    const w = world({ statuses: ["idle"] });
    // Never executes: commandStatus keeps answering "not yet".
    w.io.enqueueQuiesce = async () => ({ command_id: "dead", target_device_id: "laptop" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("did not pick up the stop command");
    expect(w.calls.some((c) => c[0] === "transferToCloud")).toBe(false);
    expect(w.calls.find((c) => c[0] === "fail")?.[3]).toBe(false);
  });

  test("a transfer error fails the row (fence lifted by fail) and never flips ownership", async () => {
    const w = world({ statuses: ["idle"], transferError: "rsync: connection unexpectedly closed" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out).toEqual({ migration_id: "m1", outcome: "failed", detail: "rsync: connection unexpectedly closed" });
    expect(w.calls.some((c) => c[0] === "finish")).toBe(false);
    expect(w.calls.find((c) => c[0] === "fail")).toEqual(["fail", "m1", "rsync: connection unexpectedly closed", false]);
  });

  // jx758nr: moved to a host whose login had lapsed, it lost its background
  // workflow to the stop and resumed on "Login expired".
  test("a rehearsal that finds the transfer would fail refuses the move before the session is stopped", async () => {
    const w = world({ statuses: ["idle"], rehearsalBlockers: ["this folder and the host checkout both changed a.ts; nothing was moved"] });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("both changed a.ts");
    expect(out.detail).toContain("left running here");
    expect(w.calls.some((c) => c[0] === "quiesce" || c[0] === "transferToCloud")).toBe(false);
  });

  test("the row's paths to bring reach the rehearsal and the transfer, and what is still missing reaches the notice", async () => {
    const w = world({ statuses: ["idle"], rehearsalMissing: ["/Users/me/.data"] });
    const out = await migrateRow(w.io, w.batch, row({ bring_paths: ["/Users/me/src/other"] }), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "rehearse")).toEqual(["rehearse", ["/Users/me/src/other"]]);
    expect(w.calls.find((c) => c[0] === "bring")).toEqual(["bring", ["/Users/me/src/other"]]);
    expect(w.calls.find((c) => c[0] === "noticeMissing")).toEqual(["noticeMissing", ["/Users/me/.data"]]);
  });

  test("a host with no Claude login is refused before the session is stopped", async () => {
    const w = world({ statuses: ["idle"], hostLoginGap: "this machine has none to give it: logged-out stub (empty tokens)" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("has no Claude login");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  test("a host whose cast cannot be brought to this laptop's version is refused before the session is stopped", async () => {
    const w = world({ statuses: ["idle"], hostCastGap: "the host runs cast 1.1.200, behind this laptop's 1.1.213, and installing 1.1.213 failed: ssh: timeout" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("behind this laptop's 1.1.213");
    expect(out.detail).toContain("left running here");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  // jx72f3a: moved onto a t3.medium with swap 80% full, where its typecheck
  // was OOM-killed and its dev server died within seconds.
  test("a host out of memory is refused before the session is stopped", async () => {
    const w = world({ statuses: ["idle"], hostRoom: { refuse: "swap 1.6 of 2.0 GB used" } });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("has no room for another session (swap 1.6 of 2.0 GB used)");
    expect(out.detail).toContain("left running here");
    expect(w.kinds()).toEqual(["begin", "fail"]);
  });

  test("a host smaller than the repo needs takes the session, and the notice says what will not run there", async () => {
    const w = world({ statuses: ["idle"], hostRoom: { small: "it has 3.7 GB of memory and this repo needs 12.0 GB" } });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    const finish = w.calls.find((c) => c[0] === "finish")?.[2] as { verification: string };
    expect(finish.verification).toStartWith("heads match. This host is too small");
    expect(finish.verification).toContain("3.7 GB of memory");
    expect(finish.verification).toContain("cast check");
  });

  test("a resume that errors on the destination is reported as a failure of the moved session", async () => {
    const w = world({ statuses: ["idle"], resumeError: "No local checkout" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.find((c) => c[0] === "confirm")).toEqual(["confirm", "m1", false, "moved, but the resume on Linux box failed: No local checkout"]);
  });

  test("a resume nobody confirms still counts as moved, with an honest stage", async () => {
    const w = world({ statuses: ["idle"], resumeNeverExecutes: true });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.calls.find((c) => c[0] === "confirm")?.[3]).toBe("moved to Linux box; it was not started there; the next message sent to it starts it");
  });

  test("safe offload never marks an unconfirmed destination resume successful", async () => {
    const w = world({ statuses: ["idle"], resumeNeverExecutes: true });
    w.batch.interrupt_on_timeout = false;
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.calls.find((c) => c[0] === "confirm")?.[2]).toBe(false);
    expect(out.detail).toContain("never picked up its resume");
  });

  test("a refused begin is a skip, not a failure", async () => {
    const w = world({ begin: { m1: { ok: false, reason: "row is cancelled" } } });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out).toEqual({ migration_id: "m1", outcome: "skipped", detail: "row is cancelled" });
    expect(w.kinds()).toEqual(["begin"]);
  });

  test("cancelling the batch during the idle wait releases the row as cancelled", async () => {
    const w = world({ statuses: ["working", "working", "working"], cancelAfterPolls: 2 });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("cancelled");
    expect(w.calls.find((c) => c[0] === "fail")).toEqual(["fail", "m1", "cancelled before the transfer started", true]);
    expect(w.calls.some((c) => c[0] === "quiesce")).toBe(false);
  });

  test("Cancel during the checks and the rehearsal of an idle session's move is honoured before the stop", async () => {
    const w = world({ statuses: ["idle"], cancelAfterPolls: 1 });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("cancelled");
    expect(w.calls.some((c) => c[0] === "rehearse")).toBe(true);
    expect(w.calls.some((c) => c[0] === "quiesce" || c[0] === "transferToCloud")).toBe(false);
    // It never said it waits for a turn: there was none.
    expect(w.calls.filter((c) => c[0] === "report").map((c) => c[3])).toEqual(["checking Linux box", "rehearsing the move"]);
  });

  test("Cancel after the last poll: the refused stop settles the row as cancelled and the session keeps running here", async () => {
    const w = world({ statuses: ["idle"], cancelAtStop: true });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("cancelled");
    expect(w.calls.filter((c) => c[0] === "fail")).toEqual([["fail", "m1", "cancelled before the transfer started", true]]);
    expect(w.calls.some((c) => c[0] === "restore" || c[0] === "transferToCloud")).toBe(false);
  });

  test("a stop refused for another reason fails the row with that reason", async () => {
    const w = world({ statuses: ["idle"], stopError: "This move must not interrupt a running turn" });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out).toMatchObject({ outcome: "failed", detail: "This move must not interrupt a running turn" });
  });

  test("a cloud host that never comes online fails the row after the stop", async () => {
    const w = world({ statuses: ["idle"], deviceOnline: false });
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toBe("Linux box never came online");
    expect(w.calls.some((c) => c[0] === "transferToCloud")).toBe(false);
  });

  test("safe offload verifies the host is online before stopping the source", async () => {
    const w = world({ statuses: ["idle"], deviceOnline: false });
    w.batch.interrupt_on_timeout = false;
    const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(out.detail).toContain("left running locally");
    expect(w.calls.some(c => c[0] === "quiesce" || c[0] === "transferToCloud")).toBe(false);
  });
});

describe("migrateRow — a session back to the laptop", () => {
  test("a batch that leaves the files on the host asks the pull for the conversation alone", async () => {
    const begin = { m1: facts({ direction: "to_local", owner_device_id: "box", owner_is_remote: true, owner_label: "Linux box", to_device_id: "laptop", to_label: "MacBook", project_path: "/home/ubuntu/work/repo", agent_status: "idle" }) };
    const w = world({ begin });
    w.batch.leave_files = true;
    expect((await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.calls.some((c) => c[0] === "leaveFiles")).toBe(true);
    const plain = world({ begin });
    await migrateRow(plain.io, plain.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    expect(plain.calls.some((c) => c[0] === "leaveFiles")).toBe(false);
  });

  test("wakes the box, stops the session THERE, pulls, flips to this machine", async () => {
    const w = world({ begin: { m1: facts({ direction: "to_local", owner_device_id: "box", owner_is_remote: true, owner_label: "Linux box", to_device_id: "laptop", to_label: "MacBook", project_path: "/home/ubuntu/work/repo/.codecast/worktrees/a", agent_status: "idle" }) } });
    const out = await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.kinds()).toEqual(["begin", "report", "prepareHost", "deviceOnline", "quiesce", "report", "transferToLocal", "report", "finish", "notice", "confirm"]);
    expect(w.calls.find((c) => c[0] === "prepareHost")).toEqual(["prepareHost", "box"]);
    expect(w.calls.find((c) => c[0] === "finish")?.[2]).toMatchObject({ project_path: "/Users/me/src/repo/.codecast/worktrees/a", source_path: "/home/ubuntu/work/repo/.codecast/worktrees/a" });
  });
});

describe("migrateRow — back from a cloud host that cannot wake", () => {
  const backFacts = facts({ direction: "to_local", owner_device_id: "box", owner_is_remote: true, owner_label: "Mac mini", to_device_id: "laptop", to_label: "MacBook", project_path: "/Users/codecast/src/repo", agent_status: "idle" });
  const host = { id: "i-0abc", region: "us-east-2" } as any;

  test("an account AWS will not start resumes the synced conversation on the destination", async () => {
    const w = world({ begin: { m1: backFacts }, prepareHostError: new HostCannotStart(host, "aws: [ERROR]: An error occurred (Blocked) when calling the StartInstances operation") });
    const out = await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    expect(out.outcome).toBe("done");
    expect(w.kinds()).toEqual(["begin", "report", "prepareHost", "resumeWithoutSource", "notice", "confirm"]);
    expect(String(w.calls.find((c) => c[0] === "resumeWithoutSource")?.[2])).toContain("Mac mini cannot wake");
    expect(String(w.calls.find((c) => c[0] === "notice")?.[2])).toContain("/Users/codecast/src/repo");
    expect(w.calls.find((c) => c[0] === "confirm")?.slice(0, 3)).toEqual(["confirm", "m1", true]);
  });

  test("a terminated host does the same", async () => {
    const w = world({ begin: { m1: backFacts }, prepareHostError: new HostGone(host) });
    expect((await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger())).outcome).toBe("done");
    expect(w.kinds()).toContain("resumeWithoutSource");
  });

  test("Cancel while the host is being woken settles the row as cancelled, with nothing resumed here", async () => {
    const w = world({ begin: { m1: backFacts }, prepareHostError: new HostGone(host), cancelAtHandoff: true });
    const out = await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    expect(out.outcome).toBe("cancelled");
    expect(w.calls.filter((c) => c[0] === "fail")).toEqual([["fail", "m1", "cancelled before the transfer started", true]]);
    expect(w.calls.some((c) => c[0] === "notice" || c[0] === "confirm")).toBe(false);
  });

  const runHere = async (opts: Parameters<typeof world>[0]) => {
    const w = world({ begin: { m1: facts({ direction: "to_local", owner_device_id: "box", to_device_id: "laptop", to_label: "MacBook", agent_status: "idle" }) }, resumeNeverExecutes: true, ...opts });
    w.batch.interrupt_on_timeout = false;
    const out = await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    return { out, confirm: w.calls.find((c) => c[0] === "confirm")! };
  };

  test("a move back whose resume nobody took has landed, and says a message starts it, whether or not the queue closed the resume", async () => {
    for (const resumeExpired of [false, true]) {
      const { out, confirm } = await runHere({ resumeExpired });
      expect(out.outcome).toBe("done");
      expect(confirm.slice(2)).toEqual([true, "moved to MacBook; it was not started there; the next message sent to it starts it"]);
    }
  });

  test("a resume the destination took and is still working on is starting, not lost", async () => {
    for (const resumeExpired of [false, true]) {
      const { confirm } = await runHere({ resumeClaimed: true, resumeExpired });
      expect(confirm.slice(2)).toEqual([true, "moved to MacBook; that machine took its resume and is still starting it"]);
    }
  });

  test("the runner reports what the server made of the landing", async () => {
    expect((await runHere({ confirmed: { status: "failed", error: "not confirmed" } })).out).toMatchObject({ outcome: "failed", detail: "not confirmed" });
  });

  test("a wake that fails for any other reason leaves the session where it is", async () => {
    const w = world({ begin: { m1: backFacts }, prepareHostError: new Error("ssh: connect to host timed out") });
    const out = await migrateRow(w.io, w.batch, row({ direction: "to_local", from_device_id: "box", to_device_id: "laptop" }), new SharedTreeLedger());
    expect(out.outcome).toBe("failed");
    expect(w.kinds()).not.toContain("resumeWithoutSource");
  });
});

describe("shared worktrees", () => {
  test("two sessions in one worktree push the tree once; the second waits and pushes only its transcript", async () => {
    const w = world({
      batch: { concurrency: 2 },
      rows: [row(), row({ migration_id: "m2", conversation_id: "c2", session_id: "s2", short_id: "bbbbbbb", position: 1 })],
      begin: { m1: facts({ agent_status: "idle" }), m2: facts({ conversation_id: "c2", session_id: "s2", agent_status: "idle" }) },
    });
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => o.outcome)).toEqual(["done", "done"]);
    const pushes = w.calls.filter((c) => c[0] === "transferToCloud");
    expect(pushes).toHaveLength(2);
    const trees = pushes.filter((c) => c[2] === false);
    const transcripts = pushes.filter((c) => c[2] === true);
    expect(trees).toHaveLength(1);
    expect(transcripts).toHaveLength(1);
    // The tree push finished before the transcript-only push began.
    expect(w.calls.indexOf(trees[0])).toBeLessThan(w.calls.indexOf(transcripts[0]));
  });

  test("a failed tree push releases the followers to push the tree themselves", async () => {
    const ledger = new SharedTreeLedger();
    expect(ledger.claim("k")).toBe(true);
    expect(ledger.claim("k")).toBe(false);
    let followerRan = false;
    const follower = ledger.awaitPushed("k").then(() => { followerRan = true; });
    ledger.release("k");
    await follower;
    expect(followerRan).toBe(true);
    // After the release the key is free again: the follower becomes the owner.
    expect(ledger.claim("k")).toBe(true);
  });
});

describe("runBatch", () => {
  test("takes only this batch's queued rows, in position order, and tallies", async () => {
    const w = world({
      rows: [row({ migration_id: "m3", position: 2 }), row({ migration_id: "m1", position: 0 }), row({ migration_id: "m2", position: 1, status: "done" })],
      begin: { m1: facts({ agent_status: "idle" }), m3: facts({ agent_status: "idle" }) },
    });
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => o.migration_id)).toEqual(["m1", "m3"]);
    expect(w.calls.filter((c) => c[0] === "begin").map((c) => c[1])).toEqual(["m1", "m3"]);
    expect(String(w.calls.at(-1)?.[1])).toContain("2 done");
  });

  test("a row whose failure report itself throws fails alone; the runner moves the rest", async () => {
    const w = world({
      batch: { concurrency: 1 },
      rows: [row(), row({ migration_id: "m2", conversation_id: "c2", session_id: "s2", short_id: "bbbbbbb", position: 1 })],
      begin: { m1: facts({ agent_status: "idle" }), m2: facts({ conversation_id: "c2", session_id: "s2", agent_status: "idle" }) },
    });
    const transfer = w.io.transferToCloud;
    w.io.transferToCloud = async (f, o) => {
      if (f.session_id !== "s2") throw new Error("lost connection");
      return transfer(f, o);
    };
    let failCalls = 0;
    w.io.fail = async () => { failCalls++; throw new Error("ECONNRESET: The socket connection was closed unexpectedly"); };
    const outcomes = await runBatch(w.io);
    expect(outcomes.map((o) => [o.migration_id, o.outcome])).toEqual([["m1", "failed"], ["m2", "done"]]);
    expect(failCalls).toBe(2);
  });

  test("no batch → throws", async () => {
    const w = world({});
    w.io.loadBatch = async () => null;
    await expect(runBatch(w.io)).rejects.toThrow("no such batch");
  });
});


test("safe offload cannot report success when no destination resume was queued", async () => {
  const w = world({ statuses: ["idle"] });
  w.batch.interrupt_on_timeout = false;
  w.io.finish = async () => ({ ok: true, resume_command_id: null });
  const out = await migrateRow(w.io, w.batch, row(), new SharedTreeLedger());
  expect(out.outcome).toBe("failed");
  expect(out.detail).toContain("no destination resume was queued");
  expect(w.calls.find(c => c[0] === "confirm")?.[2]).toBe(false);
});

describe("whileReporting", () => {
  test("a long transfer re-reports its stage with the time so far, and stops once it ends", async () => {
    const reports: string[] = [];
    let now = 0;
    const io = { now: () => now, report: async (_id: string, p: { stage?: string }) => { reports.push(p.stage ?? ""); } };
    const out = await whileReporting(io as any, "m1", "pulling", async () => {
      now = 3 * 60_000;
      await new Promise((r) => setTimeout(r, 30));
      return "ok";
    }, 5);
    expect(out).toBe("ok");
    expect(reports[0]).toBe("pulling");
    expect(reports.slice(1).length).toBeGreaterThan(0);
    expect(reports[1]).toBe("pulling (3m so far)");
    const settled = reports.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(reports.length).toBe(settled);
  });
});
