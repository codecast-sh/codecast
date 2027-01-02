import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_CONVERSATION_HEADER, CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
import { withBody } from "./lib/noMemoryGate";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL, NO_MEMORY_WRITE_REFUSAL } from "./lib/noMemory";

afterEach(finishBackends);

// A session started without memory reads no other session, and no agent reads
// it. Every route is behind one gate (lib/noMemoryGate.ts, applied to the
// router), and a call is an agent's when it names its session in a header.

async function world() {
  const w = await seed();
  const quiet = await w.conv({ no_memory: true, title: "Quiet one", session_id: "sess-quiet" });
  const other = await w.conv({ title: "Ordinary one", session_id: "sess-other" });
  const worker = await w.conv({ title: "Quiet worker", session_id: "sess-worker", parent_conversation_id: quiet, is_subagent: true });
  // A child linked to its parent after it started has not copied the flag.
  const lateChild = await w.conv({ title: "Late child", session_id: "sess-late" });
  await w.t.run((ctx: any) => ctx.db.patch(lateChild, { parent_conversation_id: quiet, is_subagent: true }));
  const call = async (path: string, body: Record<string, unknown>, as?: { session?: string; conversation?: unknown }) => {
    const res = await w.t.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(as?.session ? { [CALLER_SESSION_HEADER]: as.session } : {}),
        ...(as?.conversation ? { [CALLER_CONVERSATION_HEADER]: String(as.conversation) } : {}),
      },
      body: JSON.stringify({ api_token: ANA_TOKEN, ...body }),
    });
    return { status: res.status, body: await res.json().catch(() => null) } as { status: number; body: any };
  };
  return { ...w, quiet, other, worker, lateChild, call };
}

describe("a session without memory", () => {
  test("cannot read another session, however the read is made", async () => {
    const w = await world();
    for (const [path, body] of [
      ["/cli/read", { conversation_id: String(w.other) }],
      ["/cli/read/ask", { conversation_id: String(w.other), question: "what happened" }],
      ["/cli/export", { conversation_id: String(w.other) }],
      ["/cli/tree", { conversation_id: String(w.other) }],
      ["/cli/session-links", { session_id: "sess-other" }],
      ["/cli/handoff", { conversation_id: String(w.other) }],
      ["/cli/sessions", { session_ids: ["sess-other"] }],
      ["/cli/inbox", { session_ids: ["sess-other"] }],
    ] as const) {
      const r = await w.call(path, body, { session: "sess-quiet" });
      expect(r.status, path).toBe(403);
      expect(r.body.error, path).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
  });

  test("cannot search, list or summarise sessions in general", async () => {
    const w = await world();
    for (const path of ["/cli/search", "/cli/feed", "/cli/similar", "/cli/blame", "/cli/decisions", "/cli/timeline", "/cli/org/scope-feed", "/cli/inbox"]) {
      const r = await w.call(path, { query: "anything", file_path: "a.ts", session_ids: undefined }, { session: "sess-quiet" });
      expect(r.status, path).toBe(403);
      expect(r.body.error, path).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
  });

  test("can read itself and the agents it started, found by session id or conversation id", async () => {
    const w = await world();
    for (const target of [String(w.quiet), "sess-quiet", String(w.worker), "sess-worker", String(w.lateChild)]) {
      const r = await w.call("/cli/read", { conversation_id: target }, { session: "sess-quiet" });
      expect(r.status, target).not.toBe(403);
    }
    // Named by the conversation id its harness exported, not its session uuid.
    expect((await w.call("/cli/read", { conversation_id: String(w.quiet) }, { conversation: w.quiet })).status).not.toBe(403);
  });

  test("a child linked to its parent after it started runs without memory too", async () => {
    const w = await world();
    const r = await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-late" });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });

  test("cannot add to the project's memory or record decisions, and still answers decisions it asks", async () => {
    const w = await world();
    for (const [path, body] of [
      ["/cli/decisions/add", { text: "use bun" }],
      ["/cli/patterns/add", { text: "always bun" }],
      ["/cli/docs/create", { title: "Note", content: "x", pinned: true }],
      ["/cli/docs/update", { id: "x", pinned: true }],
      ["/cli/docs/patch", { id: "x", pinned: true }],
    ] as const) {
      const r = await w.call(path, body, { session: "sess-quiet" });
      expect(r.status, path).toBe(403);
      expect(r.body.error, path).toBe(NO_MEMORY_WRITE_REFUSAL);
    }
    // An unpinned doc is no memory; a decision the person must answer is not one either.
    expect((await w.call("/cli/docs/create", { title: "Note", content: "x" }, { session: "sess-quiet" })).status).not.toBe(403);
    expect((await w.call("/cli/decide", { question: "which?", options: ["a"] }, { session: "sess-quiet" })).status).not.toBe(403);
  });
});

describe("any agent asking for a session without memory", () => {
  test("is refused it, whether or not the asker runs without memory itself", async () => {
    const w = await world();
    const r = await w.call("/cli/read", { conversation_id: String(w.quiet) }, { session: "sess-other" });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    for (const ref of [String(w.quiet), "sess-quiet"]) {
      expect((await w.call("/cli/session-links", { session_id: ref }, { session: "sess-other" })).status).toBe(403);
    }
    // Its own workers are the session's own: they are the asker's when it is the parent.
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-other" })).status).not.toBe(403);
  });

  test("a person's own shell, which names no session, is not refused", async () => {
    const w = await world();
    for (const [path, body] of [["/cli/read", { conversation_id: String(w.quiet) }], ["/cli/search", { query: "Quiet" }], ["/cli/decisions/add", { text: "x" }]] as const) {
      expect((await w.call(path, body)).status, path).not.toBe(403);
    }
  });

  test("a header that names no session of the caller's own is no caller", async () => {
    const w = await world();
    const r = await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "not-a-session" });
    expect(r.status).not.toBe(403);
    // Eve's session id names nothing of Ana's.
    await w.conv({ no_memory: true, user_id: w.eve, session_id: "sess-eve" });
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-eve" })).status).not.toBe(403);
  });
});

describe("the tree a session without memory belongs to", () => {
  test("a child reads its parent, its siblings and the sessions below it", async () => {
    const w = await world();
    const sibling = await w.conv({ no_memory: true, title: "Sibling", session_id: "sess-sibling", parent_conversation_id: w.quiet, is_subagent: true });
    const grandchild = await w.conv({ no_memory: true, title: "Grandchild", session_id: "sess-grand", parent_conversation_id: w.worker, is_subagent: true });
    for (const target of ["sess-quiet", "sess-sibling", "sess-grand", String(sibling), String(grandchild)]) {
      const r = await w.call("/cli/read", { conversation_id: target }, { session: "sess-worker" });
      expect(r.status, `a child reads ${target}`).not.toBe(403);
    }
    // And its parent reads them: the tree is one.
    expect((await w.call("/cli/read", { conversation_id: "sess-grand" }, { session: "sess-quiet" })).status).not.toBe(403);
    // Not a session outside the tree.
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-worker" })).status).toBe(403);
  });

  test("a parent WITH memory that started a child without it stays closed to that child", async () => {
    const w = await world();
    const parent = await w.conv({ title: "Parent with memory", session_id: "sess-parent" });
    const child = await w.conv({ no_memory: true, title: "Child without", session_id: "sess-child", parent_conversation_id: parent, is_subagent: true });
    const twin = await w.conv({ title: "Another child with memory", session_id: "sess-twin", parent_conversation_id: parent, is_subagent: true });
    for (const target of ["sess-parent", String(parent), "sess-twin", String(twin)]) {
      const r = await w.call("/cli/read", { conversation_id: target }, { session: "sess-child" });
      expect(r.status, `the child reads ${target}`).toBe(403);
      expect(r.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
    expect((await w.call("/cli/read", { conversation_id: String(child) }, { session: "sess-child" })).status).not.toBe(403);
    // The parent may read what it started.
    expect((await w.call("/cli/read", { conversation_id: String(child) }, { session: "sess-parent" })).status).not.toBe(403);
  });

  test("a session started by a spawn or a fork belongs to the tree of the one that started it", async () => {
    const w = await world();
    const spawned = await w.conv({ no_memory: true, title: "Spawned", session_id: "sess-spawned" });
    await w.t.run((ctx: any) => ctx.db.patch(spawned, { spawned_by_conversation_id: w.quiet }));
    const forked = await w.conv({ no_memory: true, title: "Forked", session_id: "sess-forked" });
    await w.t.run((ctx: any) => ctx.db.patch(forked, { forked_from: w.worker }));
    // Neither has a parent_conversation_id: only the spawn and fork links tie them to the tree.
    expect((await w.call("/cli/read", { conversation_id: "sess-quiet" }, { session: "sess-spawned" })).status).not.toBe(403);
    expect((await w.call("/cli/read", { conversation_id: "sess-quiet" }, { session: "sess-forked" })).status).not.toBe(403);
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-spawned" })).status).toBe(403);
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-forked" })).status).toBe(403);
  });

  test("a workflow station reads the session it works on, and the run's primary", async () => {
    const w = await world();
    const run = await w.t.run((ctx: any) => ctx.db.insert("workflow_runs", { user_id: w.ana, status: "running", node_statuses: [], started_at: Date.now(), updated_at: Date.now(), spawner_conversation_id: w.quiet } as any));
    const primary = await w.conv({ no_memory: true, title: "Run log", session_id: "sess-primary", is_workflow_primary: true, workflow_run_id: run });
    await w.t.run((ctx: any) => ctx.db.patch(run, { primary_conversation_id: primary }));
    const station = await w.conv({ no_memory: true, title: "Station", session_id: "sess-station", is_workflow_sub: true, workflow_run_id: run, parent_conversation_id: primary }); // as the runner starts one
    for (const target of ["sess-quiet", "sess-primary"]) {
      expect((await w.call("/cli/read", { conversation_id: target }, { session: "sess-station" })).status, target).not.toBe(403);
    }
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-station" })).status).toBe(403);
    expect(station).toBeTruthy();
  });
});

describe("a reference is judged as the handlers rank it", () => {
  test("a short id that is also a teammate's newer session names the caller's own", async () => {
    const w = await world();
    const mine = await w.conv({ no_memory: true, title: "Mine", session_id: "sess-mine" });
    const short = String(mine).slice(0, 7);
    // Eve's newer session with the same short id, which Ana cannot read.
    await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.eve, agent_type: "claude_code", session_id: "sess-eves", title: "Eve's", short_id: short, started_at: Date.now() + 10, updated_at: Date.now() + 10, message_count: 0, is_private: true, status: "active" }));
    // Read as the no-memory session itself by the shared short id: it is its own.
    expect((await w.call("/cli/read", { conversation_id: short }, { session: "sess-mine" })).status).not.toBe(403);
  });

  test("a session the caller cannot read is answered nothing here, whether or not it ran without memory", async () => {
    const w = await world();
    await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.eve, agent_type: "claude_code", session_id: "sess-eve-quiet", title: "Eve's quiet", no_memory: true, started_at: Date.now(), updated_at: Date.now(), message_count: 0, is_private: true, status: "active" }));
    // An ordinary agent of Ana's asks for it: the handler's own answer, not the gate's "ran without memory".
    const r = await w.call("/cli/read", { conversation_id: "sess-eve-quiet" }, { session: "sess-other" });
    expect(r.body?.error ?? "").not.toBe(NO_MEMORY_TARGET_REFUSAL);
    const q = await w.call("/cli/read", { conversation_id: "sess-eve-quiet" }, { session: "sess-quiet" });
    expect(q.body?.error ?? "").not.toBe(NO_MEMORY_CALLER_REFUSAL);
  });
});

describe("a managed session's own id names the session it runs", () => {
  test("it opens no session a caller could not open by the session's uuid, in both directions", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      for (const [sid, conv] of [["managed-quiet", w.quiet], ["managed-other", w.other]] as const) {
        await ctx.db.insert("managed_sessions", { session_id: sid, conversation_id: conv, user_id: w.ana, pid: 1, started_at: Date.now(), last_heartbeat: Date.now() });
      }
    });
    // A session without memory is refused an ordinary session reached by its managed id.
    const outside = await w.call("/cli/sessions", { session_ids: ["managed-other"] }, { session: "sess-quiet" });
    expect(outside.status).toBe(403);
    expect(outside.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    // Another agent is refused a session without memory reached by its managed id.
    const hidden = await w.call("/cli/sessions", { session_ids: ["managed-quiet"] }, { session: "sess-other" });
    expect(hidden.status).toBe(403);
    expect(hidden.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    // A session without memory still reads itself that way, and a person reads both.
    expect((await w.call("/cli/sessions", { session_ids: ["managed-quiet"] }, { session: "sess-quiet" })).status).toBe(200);
    expect((await w.call("/cli/sessions", { session_ids: ["managed-quiet", "managed-other"] })).status).toBe(200);
  });
});

describe("routes that open a session by another name", () => {
  test("fork, terminal pane, terminal watch, a session's state and its originator are gated as targets", async () => {
    const w = await world();
    const named: Array<[string, Record<string, unknown>]> = [
      ["/cli/fork", { conversation_id: String(w.other) }],
      ["/cli/terminal/pane", { conversation_id: String(w.other), device_id: "d", target: "cc-1" }],
      ["/cli/terminal/watch", { conversation_id: String(w.other), device_id: "d", target: "cc-1" }],
      ["/cli/sessions/state/get", { session: "sess-other" }],
      ["/cli/sessions/originator", { conversation_id: String(w.other) }],
    ];
    for (const [path, body] of named) {
      // A session without memory outside its tree is refused.
      const refused = await w.call(path, body, { session: "sess-quiet" });
      expect(refused.status, path).toBe(403);
      expect(refused.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
    // Another agent is refused a session that ran without memory.
    const hiddenTargets: Array<[string, Record<string, unknown>]> = [
      ["/cli/fork", { conversation_id: String(w.quiet) }],
      ["/cli/terminal/pane", { conversation_id: String(w.quiet), device_id: "d", target: "cc-1" }],
      ["/cli/sessions/state/get", { session: "sess-quiet" }],
      ["/cli/sessions/originator", { conversation_id: String(w.quiet) }],
    ];
    for (const [path, body] of hiddenTargets) {
      const r = await w.call(path, body, { session: "sess-other" });
      expect(r.status, path).toBe(403);
      expect(r.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    }
    // It may fork itself and read its own state.
    expect((await w.call("/cli/sessions/state/get", { session: "sess-quiet" }, { session: "sess-quiet" })).status).not.toBe(403);
  });
});

describe("the request the gate forwards", () => {
  test("carries the original headers except the length of the body it replaced", async () => {
    const body = { api_token: "t", query: "x" };
    const sent = JSON.stringify(body);
    const request = new Request("https://x/cli/search", { method: "POST", headers: { "content-type": "application/json", "content-length": String(sent.length), [CALLER_SESSION_HEADER]: "sess-1" }, body: sent });
    const forwarded = withBody(request, body, { agent_read: true });
    expect(forwarded.headers.has("content-length")).toBe(false);
    expect(forwarded.headers.get("content-type")).toBe("application/json");
    expect(forwarded.headers.get(CALLER_SESSION_HEADER)).toBe("sess-1");
    expect(await forwarded.json()).toEqual({ ...body, agent_read: true });
  });
});
