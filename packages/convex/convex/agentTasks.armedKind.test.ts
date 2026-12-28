import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { patchTask, refreshArmedTriggerKind } from "./agentTasks";
import { armedTriggerKindFor, isArmedTriggerHomeOfKind } from "./dormancy";
import { pinCapExceeded, INBOX_PINNED_CAP } from "./inboxProjection";
import { makeFakeDb } from "./testDb";
import type { Id } from "./_generated/dataModel";

// conversations.armed_trigger_kind is the denormalized answer the inbox
// projection reads instead of agent_tasks (sync-convergence C1). One writer
// (refreshArmedTriggerKind) recomputes it from every trigger injecting into the
// home; these pin the kind rule and that the writer only writes on change.

const CONV = "conversations_home" as Id<"conversations">;

function task(overrides: Record<string, any>) {
  return {
    _id: `agent_tasks_${Math.random().toString(36).slice(2, 8)}`,
    user_id: "users_me",
    originating_conversation_id: CONV,
    schedule_type: "once",
    status: "scheduled",
    ...overrides,
  };
}

describe("armedTriggerKindFor", () => {
  test("none without an armed inject trigger", () => {
    expect(armedTriggerKindFor([])).toBe("none");
    expect(armedTriggerKindFor([task({ status: "completed" })])).toBe("none");
    expect(armedTriggerKindFor([task({ originating_conversation_id: undefined })])).toBe("none");
    expect(armedTriggerKindFor([task({ last_run_failed: true })])).toBe("none");
    expect(armedTriggerKindFor([task({ last_run_needs_attention: true })])).toBe("none");
    // Paused fires nothing until a person resumes it, so it parks nothing.
    expect(armedTriggerKindFor([task({ status: "paused" })])).toBe("none");
    expect(armedTriggerKindFor([task({ schedule_type: "recurring", status: "paused" })])).toBe("none");
  });

  test("once for an armed once trigger; standing for recurring / event, and standing wins", () => {
    expect(armedTriggerKindFor([task({})])).toBe("once");
    expect(armedTriggerKindFor([task({ status: "paused" }), task({})])).toBe("once");
    expect(armedTriggerKindFor([task({ schedule_type: "recurring", interval_ms: 1000 })])).toBe("standing");
    expect(armedTriggerKindFor([task({ schedule_type: "event", status: "running" })])).toBe("standing");
    expect(armedTriggerKindFor([task({}), task({ schedule_type: "recurring" }), task({ status: "failed" })])).toBe("standing");
  });
});

describe("isArmedTriggerHomeOfKind", () => {
  test("matches the kind and keeps the machine-delivered-last-turn rule", () => {
    expect(isArmedTriggerHomeOfKind({ armed_trigger_kind: "standing" }, "standing")).toBe(true);
    expect(isArmedTriggerHomeOfKind({ armed_trigger_kind: "standing" }, "once")).toBe(false);
    expect(isArmedTriggerHomeOfKind({}, "standing")).toBe(false);
    expect(isArmedTriggerHomeOfKind({ armed_trigger_kind: "once", last_message_preview: "<session-message from=\"x\">hi</session-message>" }, "once")).toBe(true);
    expect(isArmedTriggerHomeOfKind({ armed_trigger_kind: "once", last_message_preview: "a human typed this" }, "once")).toBe(false);
  });
});

describe("refreshArmedTriggerKind", () => {
  test("stamps the home from its injecting triggers and writes only on change", async () => {
    const db = makeFakeDb({
      conversations: [{ _id: CONV, user_id: "users_me" }],
      agent_tasks: [task({ _id: "agent_tasks_a" }), task({ _id: "agent_tasks_b", schedule_type: "recurring" })],
    });
    await refreshArmedTriggerKind({ db }, CONV as any);
    expect((await db.get(CONV)).armed_trigger_kind).toBe("standing");
    expect(db._patched.length).toBe(1);
    // Unchanged: no second write (a write is a sync-log action).
    await refreshArmedTriggerKind({ db }, CONV as any);
    expect(db._patched.length).toBe(1);
    // Pause the standing loop: the once follow-up remains.
    await db.patch("agent_tasks_b", { status: "failed" });
    await refreshArmedTriggerKind({ db }, CONV as any);
    expect((await db.get(CONV)).armed_trigger_kind).toBe("once");
    // Cancel the last one: none.
    await db.patch("agent_tasks_a", { status: "completed" });
    await refreshArmedTriggerKind({ db }, CONV as any);
    expect((await db.get(CONV)).armed_trigger_kind).toBe("none");
  });

  test("a missing home is a no-op", async () => {
    const db = makeFakeDb({ conversations: [], agent_tasks: [task({})] });
    await refreshArmedTriggerKind({ db }, CONV as any);
    expect(db._patched.length).toBe(0);
  });
});

describe("patchTask follows one trigger without reading its home's others", () => {
  // Counts the reads of agent_tasks through the home's index: the read that
  // made every claim and skip on a busy session conflict with every other.
  function seeded(kind: string, ...tasks: Record<string, any>[]) {
    const db = makeFakeDb({ conversations: [{ _id: CONV, user_id: "users_me", armed_trigger_kind: kind }], agent_tasks: tasks });
    const scans = { n: 0 };
    const query = db.query.bind(db);
    db.query = ((table: string) => { if (table === "agent_tasks") scans.n++; return query(table); }) as typeof db.query;
    const kindNow = async () => (await db.get(CONV)).armed_trigger_kind;
    const patch = async (id: string, fields: Record<string, any>) => patchTask({ db }, await db.get(id), fields);
    return { db, scans, kindNow, patch };
  }

  test("a claim and the re-arm after a skip read none of them", async () => {
    const s = seeded("standing", task({ _id: "agent_tasks_a", schedule_type: "recurring" }), task({ _id: "agent_tasks_b" }));
    await s.patch("agent_tasks_a", { status: "running", lease_holder: "d" });
    await s.patch("agent_tasks_a", { status: "scheduled", lease_holder: undefined, run_at: 5 });
    expect(s.scans.n).toBe(0);
    expect(await s.kindNow()).toBe("standing");
  });

  test("arming raises the home, and never lowers a stronger one", async () => {
    const s = seeded("none", task({ _id: "agent_tasks_a", status: "paused" }), task({ _id: "agent_tasks_b", status: "paused", schedule_type: "recurring" }));
    await s.patch("agent_tasks_a", { status: "scheduled" });
    expect(await s.kindNow()).toBe("once");
    await s.patch("agent_tasks_b", { status: "scheduled" });
    expect(await s.kindNow()).toBe("standing");
    await s.patch("agent_tasks_a", { status: "paused" });
    await s.patch("agent_tasks_a", { status: "scheduled" });
    expect(await s.kindNow()).toBe("standing");
  });

  test("a trigger that stops, fails or leaves the home gives it the survivors' kind", async () => {
    for (const fields of [{ status: "completed" }, { last_run_failed: true }, { last_run_needs_attention: true }, { schedule_type: "once", status: "paused" }, { originating_conversation_id: undefined }]) {
      const s = seeded("standing", task({ _id: "agent_tasks_a", schedule_type: "recurring" }), task({ _id: "agent_tasks_b" }));
      await s.patch("agent_tasks_a", fields);
      expect(await s.kindNow()).toBe("once");
    }
  });

  test("a trigger moved to another session arms that one", async () => {
    const s = seeded("standing", task({ _id: "agent_tasks_a", schedule_type: "recurring" }));
    await s.db.insert("conversations", { user_id: "users_me", title: "elsewhere" });
    const to = (await s.db.query("conversations").collect()).find((c: any) => c.title === "elsewhere")._id;
    await s.patch("agent_tasks_a", { originating_conversation_id: to });
    expect(await s.kindNow()).toBe("none");
    expect((await s.db.get(to)).armed_trigger_kind).toBe("standing");
  });

  test("a second write through a caller's stale copy still moves the home", async () => {
    const s = seeded("once", task({ _id: "agent_tasks_a" }));
    const copy = { ...(await s.db.get("agent_tasks_a")) };
    await patchTask({ db: s.db }, copy, { status: "paused" });
    expect(await s.kindNow()).toBe("none");
    await patchTask({ db: s.db }, copy, { status: "scheduled" });
    expect(await s.kindNow()).toBe("once");
  });
});

// ct-120513: a busy session keeps hundreds of ended triggers, and reading them on every cancel made cancels fail.
test("ending or deleting a trigger reads only the triggers still armed on its home", async () => {
  for (const end of ["cancel", "delete"]) {
    const db = makeFakeDb({
      conversations: [{ _id: CONV, user_id: "users_me", armed_trigger_kind: "standing" }],
      agent_task_revisions: [],
      agent_tasks: [
        task({ _id: "agent_tasks_ends", schedule_type: "recurring" }),
        task({ _id: "agent_tasks_waits" }),
        task({ _id: "agent_tasks_runs", status: "running" }),
        ...["completed", "failed", "cancelled", "paused"].flatMap((status) => [task({ status }), task({ status, schedule_type: "recurring" })]),
      ],
    });
    const read: string[] = [];
    const query = db.query.bind(db);
    db.query = ((table: string) => {
      const q = query(table);
      if (table !== "agent_tasks") return q;
      const withIndex = q.withIndex.bind(q);
      q.withIndex = ((...args: any[]) => {
        const r = (withIndex as any)(...args);
        const collect = r.collect.bind(r);
        r.collect = async () => { const rows = await collect(); read.push(...rows.map((t: any) => t._id)); return rows; };
        return r;
      }) as typeof q.withIndex;
      return q;
    }) as typeof db.query;
    const row = await db.get("agent_tasks_ends");
    if (end === "cancel") await patchTask({ db }, row, { status: "cancelled" });
    else await deleteTaskCascade({ db }, row);
    expect(read.sort()).toEqual(["agent_tasks_runs", "agent_tasks_waits"]);
    expect((await db.get(CONV)).armed_trigger_kind).toBe("once");
  }
});

describe("pinCapExceeded", () => {
  const ME = "users_me";
  const pins = (n: number) => Array.from({ length: n }, (_, i) => ({ _id: `conversations_${i}`, user_id: ME, inbox_pinned_at: 1000 + i }));

  test("only a NEW pin at the cap is refused", async () => {
    const full = { db: makeFakeDb({ conversations: pins(INBOX_PINNED_CAP) }) };
    expect(await pinCapExceeded(full, ME as any, { inbox_pinned_at: null }, { inbox_pinned_at: 5 })).toBe(true);
    // Re-pinning an already pinned row, or unpinning, never trips it.
    expect(await pinCapExceeded(full, ME as any, { inbox_pinned_at: 3 }, { inbox_pinned_at: 5 })).toBe(false);
    expect(await pinCapExceeded(full, ME as any, { inbox_pinned_at: 3 }, { inbox_pinned_at: undefined })).toBe(false);
    expect(await pinCapExceeded(full, ME as any, { inbox_pinned_at: null }, { title: "x" })).toBe(false);
    const room = { db: makeFakeDb({ conversations: pins(INBOX_PINNED_CAP - 1) }) };
    expect(await pinCapExceeded(room, ME as any, { inbox_pinned_at: null }, { inbox_pinned_at: 5 })).toBe(false);
  });
});

// ── webDelete restamps the old home ─────────────────────────────────────────

import { deleteTaskCascade } from "./agentTasks";

describe("deleteTaskCascade", () => {
  test("deleting the last armed trigger restamps the home to none, revisions included", async () => {
    const db = makeFakeDb({
      conversations: [{ _id: CONV, user_id: "users_me", armed_trigger_kind: "once" }],
      agent_tasks: [task({ _id: "agent_tasks_only" })],
      agent_task_revisions: [
        { _id: "agent_task_revisions_1", task_id: "agent_tasks_only" },
        { _id: "agent_task_revisions_2", task_id: "agent_tasks_other" },
      ],
    });
    const t = await db.get("agent_tasks_only");
    await deleteTaskCascade({ db }, t);
    expect(db._deleted).toContain("agent_tasks_only");
    expect(db._deleted).toContain("agent_task_revisions_1");
    expect(db._deleted).not.toContain("agent_task_revisions_2");
    expect((await db.get(CONV)).armed_trigger_kind).toBe("none");
  });

  test("deleting one of two triggers keeps the survivor's kind on the home", async () => {
    const db = makeFakeDb({
      conversations: [{ _id: CONV, user_id: "users_me", armed_trigger_kind: "standing" }],
      agent_tasks: [
        task({ _id: "agent_tasks_gone", schedule_type: "recurring" }),
        task({ _id: "agent_tasks_stays" }),
      ],
      agent_task_revisions: [],
    });
    await deleteTaskCascade({ db }, await db.get("agent_tasks_gone"));
    expect((await db.get(CONV)).armed_trigger_kind).toBe("once");
  });

  test("a task with no home is a plain delete", async () => {
    const db = makeFakeDb({
      conversations: [],
      agent_tasks: [task({ _id: "agent_tasks_free", originating_conversation_id: undefined })],
      agent_task_revisions: [],
    });
    await deleteTaskCascade({ db }, await db.get("agent_tasks_free"));
    expect(db._deleted).toEqual(["agent_tasks_free"]);
    expect(db._patched.length).toBe(0);
  });
});

// ── Exhaustive writer enumeration ───────────────────────────────────────────
//
// EVERY mutation that writes agent_tasks must restamp armed_trigger_kind on
// the home conversation (sync-convergence C1): the inbox classifies from the
// denormalized field and never reads agent_tasks, so a lifecycle write that
// skips the restamp parks or surfaces a session wrongly until some other
// transition happens to fix it. Statically enforced three ways:
//   1. the patchTask chokepoint is the only ctx.db.patch whose target is a
//      task and whose payload can carry an armed-relevant field;
//   2. inserts and deletes are single sites, each followed by the restamp;
//   3. the raw patch inventory is PINNED — a new raw ctx.db.patch site fails
//      this test until it is reviewed (route it through patchTask, or add it
//      here with a written reason it cannot change the armed answer).

import { readFileSync } from "fs";
import { join } from "path";

// The fields armedTriggerKindFor / isArmedInjectTrigger read: a write to any
// of these can change the home's answer.
const ARMED_RELEVANT = [
  "status", "schedule_type", "interval_ms", "event_filter",
  "last_run_failed", "last_run_needs_attention", "originating_conversation_id",
  "canceled_on_kill_at",
];

// Every `ctx.db.patch(…)` call in the file with its full, paren-balanced text.
function extractPatchCalls(src: string): string[] {
  const calls: string[] = [];
  let from = 0;
  for (;;) {
    const at = src.indexOf("ctx.db.patch(", from);
    if (at === -1) break;
    let depth = 0;
    let end = at;
    for (let i = src.indexOf("(", at); i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    calls.push(src.slice(at, end));
    from = end;
  }
  return calls;
}

describe("every agent_tasks writer restamps the home (exhaustive)", () => {
  // The writer is agentTasks.ts, the row helpers it shares with the
  // conversation lifecycle (lib/agentTaskRows.ts, where patchTask lives), and
  // the leaves it keeps out of its import cycle (lib/triggerInsert.ts, where
  // insertTask lives, and lib/roleRouteUp.ts).
  const src = ["agentTasks.ts", "lib/agentTaskRows.ts", "lib/triggerInsert.ts", "lib/roleRouteUp.ts"].map((f) => readFileSync(join(import.meta.dir, f), "utf8")).join("\n");
  const patchCalls = extractPatchCalls(src);

  test("the patchTask chokepoint exists and restamps", () => {
    expect(src).toContain("async function patchTask");
    expect(src).toMatch(/await ctx\.db\.patch\(task\._id, patch\);\s*\n\s*if \(String\(home\) === String\(newHome\)\) \{[\s\S]{0,250}if \(home && ends\) await refreshArmedTriggerKind\(ctx, home\);\s*\n\s*else if \(home\) await followArmedTrigger\(ctx, home, before, after\);/);
  });

  test("no raw ctx.db.patch outside patchTask writes an armed-relevant field", () => {
    // The chokepoint's own call passes a variable payload; every OTHER call
    // must write only fields the armed answer never reads.
    const chokepoint = "ctx.db.patch(task._id, patch)";
    const offenders = patchCalls
      .filter((c) => c !== chokepoint)
      .filter((c) => ARMED_RELEVANT.some((f) => new RegExp(`[{,\\s]${f}\\s*:`).test(c)));
    expect(offenders).toEqual([]);
  });

  test("the raw patch inventory is pinned — a new site is a review event", () => {
    // Targets of every raw patch call, deduped. Conversation-row patches
    // (inbox stamps, agent_task_id backlink) and inert task-row fields
    // (created_by backlinks, short ids, display fields, event run_at pokes).
    const targets = patchCalls.map((c) => c.slice("ctx.db.patch(".length).split(",")[0].trim()).sort();
    expect([...new Set(targets)].sort()).toEqual([
      "alert._id",          // a recovered watch marks its overdue notification read
      "args.task_id",       // created_by backlink repair + display summary (inert fields)
      "conv._id",           // conversation rows: agent_task_id backlink / un-stash
      "conversationId",     // refreshArmedTriggerKind's own conversation stamp
      "copy._id",           // re-created trigger copies get their parent session back (created_by backlink, inert)
      "existing._id",       // notifyRunAttention re-arms an unread notifications row (not a task row)
      "pr._id",             // followShepherdTrigger: the pull request's shepherd flag (not a task row)
      "prev._id",           // superseded run fold (conversation row)
      "runConv._id",        // run conversation fold (conversation row)
      "t._id",              // adminBackfillCreatedBy (inert field)
      "task._id",           // patchTask chokepoint + short-id/run_at inert sites
      "thread._id",         // the result thread's message count (settleRunConversation)
    ]);
  });

  test("insert and delete each pair with a restamp", () => {
    // One insert site (insertTask), restamped right after by its caller path.
    expect(src.match(/\.insert\("agent_tasks"/g)?.length).toBe(1);
    expect(src).toMatch(/await followArmedTrigger\(ctx, args\.originating_conversation_id as Id<"conversations">, "none", /);
    // One delete site (deleteTaskCascade), restamping the old home.
    const deleteSites = src.match(/ctx\.db\.delete\(task\._id\)/g) ?? [];
    expect(deleteSites.length).toBe(1);
    expect(src).toMatch(/await ctx\.db\.delete\(task\._id\);\s*\n\s*if \(task\.originating_conversation_id\) await refreshArmedTriggerKind\(ctx, task\.originating_conversation_id\);/);
    // webDelete routes through the cascade.
    expect(src).toMatch(/export const webDelete[\s\S]{0,400}deleteTaskCascade\(ctx, task\)/);
  });
});

/** The local names that hold an agent_tasks row in one file: the collection
 *  a query binds, the element a for-of pulls out of it, and the row a find or
 *  a first read returns. Everything else a file patches came from some other
 *  table, so it is not this guard's business. */
function agentTaskRowNames(src: string): string[] {
  const names = new Set<string>();
  for (const m of src.matchAll(/(?:const|let)\s+(\w+)[^=\n]*=\s*(?:\(?\s*await\s+)?ctx\.db\.query\(\s*"agent_tasks"/g)) names.add(m[1]);
  for (const holder of [...names]) {
    for (const m of src.matchAll(new RegExp(`for\\s*\\(\\s*(?:const|let)\\s+(\\w+)\\s+of\\s+${holder}\\b`, "g"))) names.add(m[1]);
    for (const m of src.matchAll(new RegExp(`(?:const|let)\\s+(\\w+)[^=\\n]*=\\s*${holder}\\.(?:find|at|\\[)`, "g"))) names.add(m[1]);
  }
  return [...names];
}

describe("agent_tasks has ONE writer module (repo-wide)", () => {
  // The chokepoint guard above reads agentTasks.ts alone. This closes it: no
  // other convex module inserts an agent_tasks row or patches a row it read
  // from the agent_tasks table, so a future writer cannot escape the home
  // restamp unseen. dormancy.ts and docs.ts QUERY the table; that is fine.
  test("no convex file other than agentTasks.ts inserts into or patches agent_tasks rows", () => {
    const offenders: string[] = [];
    for (const name of readdirSync(import.meta.dir)) {
      // Deployed modules only: a name with more than one dot (a test, a
      // testkit fixture seeding a fake db) never reaches the Convex bundle.
      if (!name.endsWith(".ts") || name.split(".").length > 2 || name === "agentTasks.ts") continue;
      const src = readFileSync(join(import.meta.dir, name), "utf8");
      if (/\.insert\(\s*"agent_tasks"/.test(src)) offenders.push(`${name}: insert`);
      // A patch of a row obtained from the agent_tasks table. A file that only
      // QUERIES the table is a reader and fine, so track the names that hold
      // an agent_tasks row — the collection a query binds, and the element a
      // loop pulls out of it — and flag a patch only on one of those.
      for (const holder of agentTaskRowNames(src)) {
        if (new RegExp(`ctx\\.db\\.patch\\(\\s*${holder}\\b`).test(src)) { offenders.push(`${name}: patch`); break; }
      }
    }
    expect(offenders).toEqual([]);
  }, 120_000);
});
