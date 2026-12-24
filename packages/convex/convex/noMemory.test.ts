import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, EVE_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_CONVERSATION_HEADER, CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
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
    const eve = await w.conv({ no_memory: true, user_id: w.eve, session_id: "sess-eve" });
    expect(eve).toBeTruthy();
    expect((await w.call("/cli/read", { conversation_id: String(w.other) }, { session: "sess-eve" })).status).not.toBe(403);
    expect(EVE_TOKEN).toBeTruthy();
  });
});
