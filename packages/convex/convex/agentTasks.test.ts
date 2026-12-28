import { describe, expect, test } from "bun:test";
import { applyTaskUpdate, cancelTasksBoundToConversation, reactivateTasksCanceledOnKill } from "./agentTasks";
import { makeFakeDb } from "./testDb";

// Killing a session cancels the schedules that inject into it; restoring the
// session must bring back exactly those schedules — not ones that completed
// naturally. The stamp (canceled_on_kill_at) is what makes the restore exact,
// so these tests pin the full cancel → stamp → re-arm → clear cycle.

// Minimal stand-in for the ctx.db surface the helpers use: an eq-filtered
// withIndex(...).collect(), patch(id, fields) and get(id). The home
// conversation is a row too, so the armed_trigger_kind stamp every lifecycle
// transition writes (refreshArmedTriggerKind) is observable.
function fakeDb(rows: any[], indexes: string[] = []) {
  const db = {
    query: (_table: string) => ({
      withIndex: (name: string, cb: (q: any) => any) => {
        indexes.push(name);
        const eqs: Array<[string, any]> = [];
        const q = { eq(field: string, val: any) { eqs.push([field, val]); return q; } };
        cb(q);
        const hits = () => rows.filter((r) => eqs.every(([f, v]) => r[f] === v));
        return {
          collect: async () => hits(),
          order: (dir: "asc" | "desc") => ({ first: async () => hits().at(dir === "desc" ? -1 : 0) ?? null }),
        };
      },
    }),
    patch: async (id: string, patch: any) => {
      const row = rows.find((r) => r._id === id);
      if (row) Object.assign(row, patch);
    },
    get: async (id: string) => rows.find((r) => r._id === id) ?? null,
    insert: async (table: string, doc: any) => {
      const _id = `${table}_${rows.length}`;
      rows.push({ _id, _table: table, ...doc });
      return _id;
    },
  };
  return { db, rows };
}

const USER = "user1";
const CONV = "conv1";
const home = () => ({ _id: CONV, user_id: USER });

function taskRow(overrides: Record<string, any>): Record<string, any> {
  return {
    user_id: USER,
    originating_conversation_id: CONV,
    schedule_type: "recurring",
    interval_ms: 60 * 60 * 1000,
    status: "scheduled",
    ...overrides,
  };
}

describe("cancelTasksBoundToConversation", () => {
  test("completes armed inject schedules and stamps canceled_on_kill_at", async () => {
    const loop = taskRow({ _id: "loop" });
    const paused = taskRow({ _id: "paused", status: "paused" });
    // The scheduled loop armed the home; the paused one never counts as a wake.
    const conv = { ...home(), armed_trigger_kind: "standing" };
    const ctx = fakeDb([loop, paused, conv]);

    const n = await cancelTasksBoundToConversation(ctx as any, USER as any, CONV as any);

    expect(n).toBe(2);
    expect((conv as any).armed_trigger_kind).toBe("none"); // the home's denormalized state follows
    expect(loop.status).toBe("completed");
    expect(loop.canceled_on_kill_at).toBeGreaterThan(0);
    expect(paused.status).toBe("completed");
    expect(paused.canceled_on_kill_at).toBeGreaterThan(0);
  });

  test("leaves other conversations' schedules and spawn schedules alone", async () => {
    const other = taskRow({ _id: "other", originating_conversation_id: "conv2" });
    const spawn = taskRow({ _id: "spawn", originating_conversation_id: undefined });
    const ctx = fakeDb([other, spawn]);

    const n = await cancelTasksBoundToConversation(ctx as any, USER as any, CONV as any);

    expect(n).toBe(0);
    expect(other.status).toBe("scheduled");
    expect(spawn.status).toBe("scheduled");
  });
});

describe("reactivateTasksCanceledOnKill", () => {
  test("re-arms exactly the stamped tasks and clears the stamp", async () => {
    const killed = taskRow({ _id: "killed", status: "completed", canceled_on_kill_at: 111 });
    const natural = taskRow({ _id: "natural", status: "completed" });
    const otherConv = taskRow({ _id: "otherConv", status: "completed", canceled_on_kill_at: 111, originating_conversation_id: "conv2" });
    const ctx = fakeDb([killed, natural, otherConv]);

    const n = await reactivateTasksCanceledOnKill(ctx as any, USER as any, CONV as any);

    expect(n).toBe(1);
    expect(killed.status).toBe("scheduled");
    expect(killed.canceled_on_kill_at).toBeUndefined();
    // Recurring: re-armed one interval out, not an immediate fire.
    expect(killed.run_at).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
    expect(natural.status).toBe("completed");
    expect(otherConv.status).toBe("completed");
  });

  test("kill → restore round-trip is idempotent (second restore is a no-op)", async () => {
    const loop = taskRow({ _id: "loop" });
    const ctx = fakeDb([loop]);

    await cancelTasksBoundToConversation(ctx as any, USER as any, CONV as any);
    expect(loop.status).toBe("completed");

    expect(await reactivateTasksCanceledOnKill(ctx as any, USER as any, CONV as any)).toBe(1);
    expect(loop.status).toBe("scheduled");

    expect(await reactivateTasksCanceledOnKill(ctx as any, USER as any, CONV as any)).toBe(0);
  });
});

// A kill and its undo run these once per session in the tree. Scanning the
// runner's tasks by status read their whole trigger history each time: undoing
// the kill of a session with seven subagents read 19 MB in one mutation.
describe("kill and restore read only the conversation's own tasks", () => {
  test("both go through the originating conversation index and skip another runner's task", async () => {
    const indexes: string[] = [];
    const mine = taskRow({ _id: "mine" });
    const teammates = taskRow({ _id: "teammates", user_id: "user2" });
    const ctx = fakeDb([mine, teammates, home()], indexes);

    expect(await cancelTasksBoundToConversation(ctx as any, USER as any, CONV as any)).toBe(1);
    expect(await reactivateTasksCanceledOnKill(ctx as any, USER as any, CONV as any)).toBe(1);

    expect(new Set(indexes)).toEqual(new Set(["by_originating_conversation", "by_originating_conversation_status"]));
    expect(mine.status).toBe("scheduled");
    expect(teammates.status).toBe("scheduled");
    expect((teammates as any).canceled_on_kill_at).toBeUndefined();
  });
});

// Every effective edit — CLI or web, both go through applyTaskUpdate — must
// append an agent_task_revisions row: the pre-edit snapshot (version history)
// plus who changed what from where (audit log). A no-op edit writes nothing.
describe("applyTaskUpdate", () => {
  const ACTOR = { userId: "user1" as any, source: "cli" as const };
  const editable = () =>
    taskRow({
      _id: "t1",
      title: "Check CI",
      prompt: "Check if CI is green",
      mode: "apply",
      run_at: 1000,
    });
  const revisionsOf = (rows: any[]) => rows.filter((r) => r._table === "agent_task_revisions");

  test("records a revision with the pre-edit snapshot and the audit fields", async () => {
    const task = editable();
    const { db, rows } = fakeDb([task, home()]);

    const result = await applyTaskUpdate({ db } as any, task as any, { prompt: "Check CI and the deploy" }, ACTOR);

    expect(result).toEqual({ ok: true, changed: ["prompt"] });
    expect(task.prompt).toBe("Check CI and the deploy");
    const [rev] = revisionsOf(rows);
    expect(rev.revision).toBe(1);
    expect(rev.actor_user_id).toBe("user1");
    expect(rev.source).toBe("cli");
    expect(rev.changed_fields).toEqual(["prompt"]);
    expect(rev.before.prompt).toBe("Check if CI is green");
    expect(rev.before.title).toBe("Check CI"); // full snapshot, not just the diff
  });

  test("a prompt edit resets the stale distillation without auditing it as a change", async () => {
    const task = editable();
    task.display_title = "Old distilled name";
    task.display_summary = "Old gist";
    const { db, rows } = fakeDb([task, home()]);

    await applyTaskUpdate({ db } as any, task as any, { prompt: "New prompt" }, ACTOR);

    expect(task.display_title).toBeUndefined();
    expect(task.display_summary).toBeUndefined();
    expect(revisionsOf(rows)[0].changed_fields).toEqual(["prompt"]);
  });

  test("no-op edit writes neither a patch nor a revision", async () => {
    const task = editable();
    const { db, rows } = fakeDb([task, home()]);

    const result = await applyTaskUpdate(
      { db } as any,
      task as any,
      { prompt: "Check if CI is green", title: "Check CI" },
      ACTOR
    );

    expect(result).toEqual({ ok: true, changed: [] });
    expect(revisionsOf(rows)).toHaveLength(0);
  });

  test("revision numbers are monotonic across edits", async () => {
    const task = editable();
    const { db, rows } = fakeDb([task, home()]);

    await applyTaskUpdate({ db } as any, task as any, { title: "First rename" }, ACTOR);
    await applyTaskUpdate({ db } as any, task as any, { title: "Second rename" }, { userId: "user2" as any, source: "web" });

    const revs = revisionsOf(rows);
    expect(revs.map((r) => r.revision)).toEqual([1, 2]);
    // The chain reconstructs every version: v1 → v2 → current.
    expect(revs[0].before.title).toBe("Check CI");
    expect(revs[1].before.title).toBe("First rename");
    expect(task.title).toBe("Second rename");
    expect(revs[1].actor_user_id).toBe("user2");
    expect(revs[1].source).toBe("web");
  });

  // Each revision holds a whole prompt. Reading them all to number the next one
  // took 40 MB at 500 edits, and past 64 MB the trigger could not be edited.
  test("an edit reads one revision however long the history is", async () => {
    const task = editable();
    const history = Array.from({ length: 500 }, (_, i) => ({ _id: `rev_${i}`, _table: "agent_task_revisions", task_id: "t1", revision: i + 1 }));
    const db = makeFakeDb({ agent_tasks: [task], conversations: [home()], agent_task_revisions: history });
    let read = 0;
    const query = db.query.bind(db);
    db.query = ((table: string) => {
      const q: any = query(table);
      if (table !== "agent_task_revisions") return q;
      const collect = q.collect.bind(q);
      const first = q.first.bind(q);
      q.collect = async () => { const got = await collect(); read += got.length; return got; };
      q.first = async () => { const got = await first(); read += got ? 1 : 0; return got; };
      return q;
    }) as typeof db.query;

    await applyTaskUpdate({ db } as any, task as any, { title: "Renamed" }, ACTOR);

    expect(read).toBe(1);
    const written = db._inserted.filter((r: any) => (r.table ?? r._table) === "agent_task_revisions");
    expect(written).toHaveLength(1);
    expect((written[0].doc ?? written[0]).revision).toBe(501);
  });

  test("switching recurring to once clears the interval and audits both fields", async () => {
    const task = editable();
    const { db, rows } = fakeDb([task, home()]);

    const runAt = Date.now() + 60_000;
    const result = await applyTaskUpdate(
      { db } as any,
      task as any,
      { schedule_type: "once", run_at: runAt },
      ACTOR
    );

    expect(result.ok).toBe(true);
    expect(result.changed).toEqual(["schedule_type", "run_at", "interval_ms"]);
    expect(task.schedule_type).toBe("once");
    expect(task.interval_ms).toBeUndefined();
    expect(task.run_at).toBe(runAt);
    expect(revisionsOf(rows)[0].before.schedule_type).toBe("recurring");
    expect(revisionsOf(rows)[0].before.interval_ms).toBe(60 * 60 * 1000);
  });

  // Routing used to be the one part of a trigger an edit could not reach, so
  // rebinding one meant cancelling it and creating a replacement — a new id, a
  // lost history, and seven of them in one sitting on 2026-09-20. It is an
  // editable field like any other now, versioned and audited the same way.
  describe("routing", () => {
    const OTHER = "conv2";
    const other = () => ({ _id: OTHER, user_id: USER });

    test("unbinding turns an inject trigger into a spawn trigger that keeps its home as parent", async () => {
      const task = editable();
      const { db, rows } = fakeDb([task, home()]);

      const result = await applyTaskUpdate({ db } as any, task as any, { originating_conversation_id: null }, ACTOR);

      expect(result).toEqual({ ok: true, changed: ["originating_conversation_id", "created_by_conversation_id"] });
      expect(task.originating_conversation_id).toBeUndefined();
      expect((task as any).created_by_conversation_id).toBe(CONV);
      expect(revisionsOf(rows)[0].before.originating_conversation_id).toBe(CONV);
    });

    test("rebinding moves the trigger and refreshes BOTH homes", async () => {
      const task = editable();
      const homeConv = home();
      const otherConv = other();
      const { db } = fakeDb([task, homeConv, otherConv]);

      await applyTaskUpdate({ db } as any, task as any, { originating_conversation_id: OTHER as any }, ACTOR);

      expect(task.originating_conversation_id).toBe(OTHER);
      // The old home no longer has an armed trigger; the new one does. Without
      // the second refresh the new home's badge would lag until something else
      // touched it, because patchTask reads the binding off the pre-edit row.
      expect(homeConv.armed_trigger_kind ?? "none").toBe("none");
      expect(otherConv.armed_trigger_kind).toBeDefined();
      expect(otherConv.armed_trigger_kind).not.toBe("none");
    });

    test("the result thread and the wake flag are editable and audited", async () => {
      const task = editable();
      const { db, rows } = fakeDb([task, home(), other()]);

      const result = await applyTaskUpdate(
        { db } as any,
        task as any,
        { target_conversation_id: OTHER as any, wake_creator: true },
        ACTOR
      );

      expect(result.changed).toEqual(["target_conversation_id", "wake_creator"]);
      expect(task.target_conversation_id).toBe(OTHER);
      expect(task.wake_creator).toBe(true);
      expect(revisionsOf(rows)[0].before.target_conversation_id).toBeUndefined();
    });

    test("clearing the thread and the wake flag drops them rather than storing false", async () => {
      const task = editable();
      task.target_conversation_id = OTHER;
      task.wake_creator = true;
      const { db } = fakeDb([task, home(), other()]);

      await applyTaskUpdate(
        { db } as any,
        task as any,
        { target_conversation_id: null, wake_creator: false },
        ACTOR
      );

      expect(task.target_conversation_id).toBeUndefined();
      expect(task.wake_creator).toBeUndefined();
    });

    test("rebinding to the same session is a no-op edit", async () => {
      const task = editable();
      const { db, rows } = fakeDb([task, home()]);

      const result = await applyTaskUpdate({ db } as any, task as any, { originating_conversation_id: CONV as any }, ACTOR);

      expect(result).toEqual({ ok: true, changed: [] });
      expect(revisionsOf(rows)).toHaveLength(0);
    });
  });

  test("rejects a finished task, and a running one for fields the live run reads", async () => {
    for (const [status, edit] of [
      ["running", { model: "opus" }],
      ["completed", { title: "Nope" }],
      ["failed", { title: "Nope" }],
    ] as const) {
      const task = editable();
      task.status = status;
      const { db, rows } = fakeDb([task, home()]);
      const result = await applyTaskUpdate({ db } as any, task as any, edit, ACTOR);
      expect(result.ok).toBe(false);
      expect(task.title).toBe("Check CI");
      expect(task.model).toBeUndefined();
      expect(revisionsOf(rows)).toHaveLength(0);
    }
  });

  // The live run was handed its prompt when it started, so a run may rewrite
  // the prompt and title it will fire with next time.
  test("takes a title and prompt edit on a running task", async () => {
    const task = editable();
    task.status = "running";
    const { db } = fakeDb([task, home()]);
    const result = await applyTaskUpdate({ db } as any, task as any, { title: "Check CI twice", prompt: "Check CI on main twice" }, ACTOR);
    expect(result.ok).toBe(true);
    expect(task.title).toBe("Check CI twice");
    expect(task.prompt).toBe("Check CI on main twice");
    expect(task.status).toBe("running");
  });

  // The precheck is an editable field like any other, so `cast trigger update
  // --precheck` must be versioned and audited — not a quiet patch that leaves
  // no record of when the gate changed or who changed it.
  test("setting, changing and clearing the precheck is versioned like any edit", async () => {
    const task = editable();
    const { db, rows } = fakeDb([task, home()]);

    const set = await applyTaskUpdate({ db } as any, task as any, { precheck: "make check" }, ACTOR);
    expect(set).toEqual({ ok: true, changed: ["precheck"] });
    expect(task.precheck).toBe("make check");
    expect(revisionsOf(rows)[0].before.precheck).toBeUndefined();

    const same = await applyTaskUpdate({ db } as any, task as any, { precheck: "  make check  " }, ACTOR);
    expect(same.changed).toEqual([]);
    expect(revisionsOf(rows)).toHaveLength(1);

    // "" is how the CLI removes the gate.
    const cleared = await applyTaskUpdate({ db } as any, task as any, { precheck: "" }, ACTOR);
    expect(cleared.changed).toEqual(["precheck"]);
    expect(task.precheck).toBeUndefined();
    expect(revisionsOf(rows)[1].before.precheck).toBe("make check");
  });
});
