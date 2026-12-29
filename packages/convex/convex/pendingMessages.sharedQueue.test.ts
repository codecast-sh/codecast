import { describe, expect, test } from "bun:test";
import { enqueuePendingMessage, headOfEachQueue, mergeQueuedForUser, reorderQueuedForUser, performSessionSend } from "./pendingMessages";
import { releaseQueuedRows } from "./pendingMessageWrites";
import { byQueueOrder, queueAtBefore } from "./lib/sessionQueue";
import { SDK_QUESTION_HOLD_REASON } from "@codecast/shared/contracts/deliveryHold";
import { formatJointMessage, parseJointMessage } from "@codecast/shared/contracts/jointMessage";

// In-memory db in the shape pendingMessages.collabGrant.test.ts uses: index
// names ignored, eq constraints matched.
type Rec = Record<string, any>;
function createDb(seed: Record<string, Rec[]>) {
  const tables: Record<string, Rec[]> = {};
  for (const [t, rows] of Object.entries(seed)) tables[t] = rows.map((r) => ({ ...r }));
  let n = 0;
  const all = () => Object.values(tables).flat();
  const db = {
    async get(id: string) { return all().find((r) => r._id === id) ?? null; },
    async insert(table: string, doc: Rec) { const _id = `${table}_${++n}`; (tables[table] ??= []).push({ _id, ...doc }); return _id; },
    async patch(id: string, patch: Rec) { Object.assign(all().find((r) => r._id === id)!, patch); },
    query(table: string) {
      const cs: Array<{ f: string; v: any }> = [];
      const q: any = { eq(f: string, v: any) { cs.push({ f, v }); return q; }, gt() { return q; } };
      const run = () => (tables[table] ?? []).filter((r) => cs.every((c) => String(r[c.f]) === String(c.v)));
      const chain = {
        withIndex(_: string, b: (q: any) => unknown) { b(q); return chain; },
        filter() { return chain; },
        async collect() { return run(); },
        async first() { return run()[0] ?? null; },
        async take(k: number) { return run().slice(0, k); },
      };
      return chain;
    },
  };
  return { ctx: { db }, tables };
}

// Ann owns the session; Bob is on her team (team-visible), so both may send.
function world(rows: Rec[]) {
  return createDb({
    users: [{ _id: "uAnn", name: "Ann" }, { _id: "uBob", name: "Bob" }],
    teams: [{ _id: "t1" }],
    team_memberships: [{ _id: "m1", team_id: "t1", user_id: "uAnn" }, { _id: "m2", team_id: "t1", user_id: "uBob" }],
    conversations: [{ _id: "c1", user_id: "uAnn", team_id: "t1", workspace: "team:t1", is_private: false, team_visibility: "full", short_id: "jxc1", status: "active" }],
    pending_messages: rows,
    doc_presence: [],
  });
}
const row = (id: string, from: string, content: string, created_at: number, status = "pending") =>
  ({ _id: id, conversation_id: "c1", from_user_id: from, owner_user_id: "uAnn", content, created_at, status, retry_count: 0 });

describe("queue order", () => {
  test("a moved row's queue_at decides which row the daemon takes first", () => {
    const rows = [row("a", "uAnn", "one", 1), row("b", "uBob", "two", 2)];
    expect(headOfEachQueue(rows)[0]._id).toBe("a");
    (rows[1] as any).queue_at = queueAtBefore([rows[0]], "a")!;
    expect(headOfEachQueue(rows)[0]._id).toBe("b");
  });

  test("a poll answer goes ahead of a message held behind the open menu", () => {
    const poll = JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Cap at 2 full suites" });
    const rows = [row("typed", "uAnn", "Sorry typo I meant do all your suggestions", 1), row("q", "uAnn", "?", 2), row("answer", "uAnn", poll, 3), row("again", "uAnn", poll, 4)];
    expect(headOfEachQueue(rows).map((r) => r._id)).toEqual(["answer"]);
  });

  describe("a person's reply and a machine message held for an open question", () => {
    const held = (id: string, at: number, reason = SDK_QUESTION_HOLD_REASON) => ({ ...row(id, "uAnn", "The pull request was merged.", at), delivery_disposition_reason: reason });
    const typed = (id: string, at: number) => ({ ...row(id, "uAnn", "do it later", at), human: true });

    test("goes ahead of it, whatever order the rows are read in", () => {
      const wake = held("wake", 1), reply = typed("reply", 2);
      expect(headOfEachQueue([wake, reply]).map((r) => r._id)).toEqual(["reply"]);
      expect(headOfEachQueue([reply, wake]).map((r) => r._id)).toEqual(["reply"]);
    });

    test("goes ahead of the machine messages behind the held one too", () => {
      const rows = [held("wake", 1), row("later", "uAnn", "another wake", 2), typed("reply", 3)];
      expect(headOfEachQueue(rows).map((r) => r._id)).toEqual(["reply"]);
    });

    test("never jumps a machine message that is not held for the question, or a hold of another kind", () => {
      expect(headOfEachQueue([row("wake", "uAnn", "wake", 1), typed("reply", 2)]).map((r) => r._id)).toEqual(["wake"]);
      expect(headOfEachQueue([held("dialog", 1, "waiting for a human answer in the terminal"), typed("reply", 2)]).map((r) => r._id)).toEqual(["dialog"]);
    });

    test("leaves the held message the head when the person has not written, and a poll answer still goes first", () => {
      expect(headOfEachQueue([held("wake", 1), row("later", "uAnn", "x", 2)]).map((r) => r._id)).toEqual(["wake"]);
      const poll = JSON.stringify({ __cc_poll: true, keys: ["1"] });
      expect(headOfEachQueue([held("wake", 1), typed("reply", 2), row("answer", "uAnn", poll, 3)]).map((r) => r._id)).toEqual(["answer"]);
    });

    test("is per conversation", () => {
      const other = { ...typed("other", 2), conversation_id: "c2" };
      expect(headOfEachQueue([held("wake", 1), other]).map((r) => r._id)).toEqual(["wake", "other"]);
    });
  });

  test("nothing jumps ahead of a row the session is already taking", () => {
    expect(queueAtBefore([row("a", "uAnn", "x", 1, "injected")], "a")).toBeNull();
  });
});

describe("reorderQueuedForUser", () => {
  test("a teammate moves the last message to the front", async () => {
    const { ctx, tables } = world([row("a", "uAnn", "one", 1), row("b", "uAnn", "two", 2), row("c", "uBob", "three", 3)]);
    expect(await reorderQueuedForUser(ctx as any, "uBob" as any, "c1" as any, { messageId: "c", beforeId: "a" })).toBe("moved");
    expect(headOfEachQueue(tables.pending_messages)[0]._id).toBe("c");
  });

  test("a message being delivered does not move", async () => {
    const { ctx } = world([row("a", "uAnn", "one", 1, "injected"), row("b", "uAnn", "two", 2)]);
    expect(await reorderQueuedForUser(ctx as any, "uAnn" as any, "c1" as any, { messageId: "a", beforeId: null })).toBe("not_waiting");
  });
});

describe("mergeQueuedForUser", () => {
  test("two people's messages become one turn naming each, in queue order", async () => {
    const { ctx, tables } = world([row("a", "uAnn", "fix the header", 1), row("b", "uBob", '<user-message from="Bob">\nalso mobile\n</user-message>', 2)]);
    expect(await mergeQueuedForUser(ctx as any, "uBob" as any, "c1" as any, { messageId: "b", intoId: "a" })).toBe("merged");
    const [a, b] = tables.pending_messages;
    expect(parseJointMessage(a.content)).toEqual([{ from: "Ann", body: "fix the header" }, { from: "Bob", body: "also mobile" }]);
    expect(b.status).toBe("cancelled");
    expect(b.merged_into).toBe("a");
  });
});

describe("send together from a collaborator", () => {
  const joint = formatJointMessage([{ from: "Bob", body: "ship it" }, { from: "Ann", body: "after the tests" }]);

  test("goes out as written when the other part is Ann's live draft", async () => {
    const { ctx, tables } = world([]);
    tables.doc_presence.push({ _id: "p1", doc_id: "compose:c1", user_id: "uAnn", user_name: "Ann", draft_text: "after the tests ", updated_at: Date.now() });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxc1", body: joint, direct: true });
    expect(tables.pending_messages[0].content).toBe(joint);
  });

  test("a part naming someone who did not write it is wrapped as the sender's own words", async () => {
    const { ctx, tables } = world([]);
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxc1", body: joint, direct: true });
    const content = tables.pending_messages[0].content;
    expect(content.startsWith('<user-message from="Bob">')).toBe(true);
    expect(parseJointMessage(content)).toBeNull();
  });
});

describe("a message held by a stop and send", () => {
  test("waits through other sends and goes in, in queue order, when the turn ends", async () => {
    const { ctx, tables } = world([]);
    const conv = tables.conversations[0];
    await enqueuePendingMessage(ctx as any, conv, "uAnn" as any, { content: "do this instead", client_id: "q1", human: true, until_stopped: true });
    await performSessionSend(ctx as any, "uBob" as any, { to: "jxc1", body: "stop, wrong file", direct: true });
    const queued = tables.pending_messages.find((r) => r.client_id === "q1")!;
    expect(queued.status).toBe("held");
    expect(queued.queued).toBe(true);
    expect(await releaseQueuedRows(ctx as any, "c1" as any)).toBe(1);
    expect(queued.status).toBe("pending");
  });

  test("a queued row can be moved and merged while it waits", async () => {
    const { ctx, tables } = world([{ ...row("a", "uAnn", "one", 1, "held"), queued: true }, { ...row("b", "uBob", "two", 2, "held"), queued: true }]);
    expect(await reorderQueuedForUser(ctx as any, "uBob" as any, "c1" as any, { messageId: "b", beforeId: "a" })).toBe("moved");
    expect(await mergeQueuedForUser(ctx as any, "uAnn" as any, "c1" as any, { messageId: "a", intoId: "b" })).toBe("merged");
    expect(tables.pending_messages.find((r) => r._id === "b")!.content).toContain('from="Bob"');
  });
});

describe("a person's message goes ahead of agent messages", () => {
  const report = (id: string, at: number) => row(id, "uAnn", '<scheduled-task title="Worker ended its turn">done</scheduled-task>', at);

  test("goes in before the worker reports already waiting", async () => {
    const { ctx, tables } = world([report("w1", 1), report("w2", 2)]);
    await performSessionSend(ctx as any, "uAnn" as any, { to: "jxc1", body: "how is this going?", direct: true });
    const order = [...tables.pending_messages].sort(byQueueOrder).map((r) => r.content);
    expect(order[0]).toContain("how is this going?");
    expect(headOfEachQueue(tables.pending_messages)[0].content).toContain("how is this going?");
  });

  test("stays behind another person's message that was waiting first", async () => {
    const { ctx, tables } = world([{ ...row("h1", "uBob", "first person", 1), human: true }, report("w1", 2)]);
    await performSessionSend(ctx as any, "uAnn" as any, { to: "jxc1", body: "second person", direct: true });
    expect([...tables.pending_messages].sort(byQueueOrder).map((r) => r._id === "h1" || r._id === "w1" ? r._id : "new")).toEqual(["h1", "new", "w1"]);
  });

  test("stays behind a person's message that waits behind an agent message", async () => {
    const { ctx, tables } = world([report("w1", 1), { ...row("h1", "uBob", "first person", 2), human: true }, report("w2", 3)]);
    await performSessionSend(ctx as any, "uAnn" as any, { to: "jxc1", body: "second person", direct: true });
    expect([...tables.pending_messages].sort(byQueueOrder).map((r) => r._id.startsWith("pending_messages") ? "new" : r._id)).toEqual(["w1", "h1", "new", "w2"]);
  });

  test("a message from another session keeps its place", async () => {
    const { ctx, tables } = world([report("w1", 1)]);
    await enqueuePendingMessage(ctx as any, tables.conversations[0], "uAnn" as any, { content: "from a worker", client_id: "s1" });
    expect(headOfEachQueue(tables.pending_messages)[0]._id).toBe("w1");
  });
});
