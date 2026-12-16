import { describe, expect, it } from "bun:test";
import {
  MAX_COLD_WARM_PER_PASS,
  MAX_DEEPEN_PER_PASS,
  WARM_DEEP_RANKS,
  WARM_DEEP_ROWS,
  WARM_TAIL_ROWS,
  planWarm,
  readForward,
  rereadAnchor,
  warmDepthForRank,
  type WarmRow,
} from "../inboxWarm";
import { useInboxStore } from "../../store/inboxStore";
import { HOSTED_AGENT_TYPE } from "@codecast/shared/contracts/assistant";

function row(id: string, over: Partial<WarmRow> = {}): WarmRow {
  return {
    id,
    serverCount: 500,
    storedCount: 0,
    hasMoreAbove: false,
    newestTs: null,
    syncedCount: undefined,
    inFlight: false,
    ...over,
  };
}

describe("planWarm", () => {
  it("warms the top of the rendered list to the deep window and the rest to the tail", () => {
    const rows = Array.from({ length: WARM_DEEP_RANKS + 5 }, (_, i) => row(`c${i}`));
    const actions = planWarm(rows);
    expect(actions[0]).toEqual({ kind: "cold", id: "c0", rows: WARM_DEEP_ROWS, serverCount: 500 });
    expect(actions[WARM_DEEP_RANKS - 1]).toMatchObject({ kind: "cold", rows: WARM_DEEP_ROWS });
    expect(actions[WARM_DEEP_RANKS]).toMatchObject({ kind: "cold", id: `c${WARM_DEEP_RANKS}`, rows: WARM_TAIL_ROWS });
    expect(warmDepthForRank(0)).toBe(WARM_DEEP_ROWS);
    expect(warmDepthForRank(WARM_DEEP_RANKS)).toBe(WARM_TAIL_ROWS);
  });

  it("bounds cold warms per pass in on-screen order", () => {
    const rows = Array.from({ length: MAX_COLD_WARM_PER_PASS + 20 }, (_, i) => row(`c${i}`));
    const actions = planWarm(rows);
    expect(actions.length).toBe(MAX_COLD_WARM_PER_PASS);
    expect(actions[actions.length - 1].id).toBe(`c${MAX_COLD_WARM_PER_PASS - 1}`);
  });

  it("deepens a shallow tail inside the deep tier only when older rows exist", () => {
    const shallow = row("top", { storedCount: WARM_TAIL_ROWS, hasMoreAbove: true, newestTs: 10, syncedCount: 500 });
    const complete = row("done", { storedCount: 30, hasMoreAbove: false, newestTs: 10, syncedCount: 500 });
    expect(planWarm([shallow, complete])).toEqual([
      { kind: "deepen", id: "top", rows: WARM_DEEP_ROWS - WARM_TAIL_ROWS },
    ]);
  });

  it("does not deepen a row below the deep tier that already holds its tail", () => {
    const rows = Array.from({ length: WARM_DEEP_RANKS }, (_, i) =>
      row(`c${i}`, { storedCount: WARM_DEEP_ROWS, newestTs: 10, syncedCount: 500 }));
    rows.push(row("low", { storedCount: WARM_TAIL_ROWS, hasMoreAbove: true, newestTs: 10, syncedCount: 500 }));
    expect(planWarm(rows)).toEqual([]);
  });

  it("bounds deepens per pass", () => {
    const rows = Array.from({ length: MAX_DEEPEN_PER_PASS + 5 }, (_, i) =>
      row(`c${i}`, { storedCount: 10, hasMoreAbove: true, newestTs: 10, syncedCount: 500 }));
    expect(planWarm(rows).length).toBe(MAX_DEEPEN_PER_PASS);
  });

  it("fetches the delta only once message_count grows past the synced mark", () => {
    const caught = row("a", { storedCount: WARM_DEEP_ROWS, newestTs: 10, syncedCount: 500 });
    const grown = row("b", { storedCount: WARM_DEEP_ROWS, newestTs: 42, syncedCount: 400 });
    expect(planWarm([caught, grown])).toEqual([{ kind: "delta", id: "b", after: 41, serverCount: 500 }]);
  });

  it("skips rows in flight and rows with no messages yet", () => {
    expect(planWarm([row("x", { inFlight: true }), row("y", { serverCount: 0 })])).toEqual([]);
  });

  it("fetches the store row first for a session the store does not hold", () => {
    expect(planWarm([row("r", { serverCount: null })])).toEqual([{ kind: "row", id: "r" }]);
    expect(planWarm([row("r", { serverCount: null, storedCount: 5, newestTs: 9 })])).toEqual([{ kind: "row", id: "r" }]);
  });
});

describe("rereadAnchor", () => {
  const rows = [{ timestamp: 100 }, { timestamp: 200 }, { timestamp: 300 }];
  it("re-reads from the newest row for a coding session", () => {
    expect(rereadAnchor(rows, "claude_code")).toBe(299);
  });
  it("re-reads the whole cached window of a hosted conversation", () => {
    expect(rereadAnchor(rows, HOSTED_AGENT_TYPE)).toBe(99);
  });
  it("has nothing to anchor on an empty cache", () => {
    expect(rereadAnchor([], HOSTED_AGENT_TYPE)).toBeNull();
  });
  it("plans a hosted delta from the window's first row", () => {
    const grown = row("h", { storedCount: WARM_DEEP_ROWS, newestTs: 300, rereadFrom: 99, syncedCount: 400 });
    expect(planWarm([grown])).toEqual([{ kind: "delta", id: "h", after: 99, serverCount: 500 }]);
  });
});

describe("readForward heals a stale row in the middle of a hosted turn", () => {
  it("replaces the mid-stream 'I' second of four, with an equal count", async () => {
    const id = "jx7766rrazgm7t4qmps950dpsh8fvfq8";
    const user = { _id: "m1", role: "user", content: "Make a packing list as a table", timestamp: 1000 };
    const stale = { _id: "m2", role: "assistant", content: "I", timestamp: 2000 };
    const full = { ...stale, content: "I'll create a packing list for your October camping trip", tool_calls: [{ id: "t1", name: "write_doc", input: "{}" }] };
    const results = { _id: "m3", role: "user", content: "", tool_results: [{ tool_use_id: "t1", content: "ok" }], timestamp: 3000 };
    const final = { _id: "m4", role: "assistant", content: "Here is the list.", timestamp: 4000 };
    useInboxStore.getState().setMessages(id, [user, stale, results, final] as any, { initialized: true });
    const server = [user, full, results, final];
    const convex = {
      query: async (_fn: unknown, args: { after_timestamp: number }) => ({
        messages: server.filter((m) => m.timestamp > args.after_timestamp),
        has_more: false,
        last_timestamp: server[server.length - 1].timestamp,
      }),
    };
    const local = useInboxStore.getState().messages[id];
    expect(await readForward(convex, id, rereadAnchor(local, HOSTED_AGENT_TYPE)!)).toBe(4);
    const healed = useInboxStore.getState().messages[id];
    expect(healed.length).toBe(4);
    expect(healed[1].content).toBe(full.content);
    expect((healed[1] as any).tool_calls?.[0]?.name).toBe("write_doc");
  });
});

describe("warmRowsFromState", () => {
  // A collapsed section (or a chip, the favorites shelf, the other scope)
  // hides a row from the render but not from the inbox. Expanding it, or a
  // jump that reveals it, must open a warm row.
  it("covers inbox rows the render hides", async () => {
    const { warmRowsFromState } = await import("../inboxWarm");
    const id = "jx7ccccccccccccccccccccccccccccc";
    useInboxStore.setState({
      sessions: {
        [id]: { _id: id, session_id: "s", agent_type: "claude_code", message_count: 3, is_idle: true, has_pending: false, last_user_message: "hi", started_at: Date.now(), updated_at: Date.now(), title: "T" } as any,
      },
      messages: {}, pagination: {},
      clientState: { ui: { inbox_view_mode: "recent" } } as any,
      collapsedSections: { all: true },
    });
    try {
      const st = useInboxStore.getState();
      expect(st.visualOrder()).toEqual([]);
      expect(warmRowsFromState(st).map((r) => r.id)).toEqual([id]);
    } finally {
      useInboxStore.setState({ sessions: {}, messages: {}, pagination: {}, clientState: {} as any, collapsedSections: {} });
    }
  });

  // A role's standing session files behind its role card (or only on the org
  // page) and may have no row in the store at all.
  it("covers every role's standing session", async () => {
    const { warmRowsFromState } = await import("../inboxWarm");
    const fromTree = "jx7ddddddddddddddddddddddddddddd";
    const fromRow = "jx7eeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    useInboxStore.setState({
      sessions: {
        [fromRow]: { _id: fromRow, session_id: "s", agent_type: "claude_code", message_count: 7, standing_role_id: "role2", is_anchor: true, inbox_dismissed_at: Date.now(), started_at: Date.now(), updated_at: Date.now(), title: "Role" } as any,
      },
      messages: {}, pagination: {},
      orgTree: { roles: [{ _id: "role1", standing: { conversation_id: fromTree } }], people: [], anchors: [] } as any,
      clientState: {} as any,
    });
    try {
      const rows = warmRowsFromState(useInboxStore.getState());
      expect(rows.find((r) => r.id === fromTree)?.serverCount).toBeNull();
      expect(rows.find((r) => r.id === fromRow)?.serverCount).toBe(7);

      // A copy seeded without is_anchor files as an active card: refetch it.
      useInboxStore.setState({
        sessions: { ...useInboxStore.getState().sessions, [fromTree]: { _id: fromTree, session_id: "s", agent_type: "claude_code", message_count: 4, started_at: Date.now(), updated_at: Date.now(), title: "Lead" } as any },
      });
      expect(warmRowsFromState(useInboxStore.getState()).find((r) => r.id === fromTree)?.serverCount).toBeNull();
      useInboxStore.setState({
        sessions: { ...useInboxStore.getState().sessions, [fromTree]: { ...useInboxStore.getState().sessions[fromTree], is_anchor: true } as any },
      });
      expect(warmRowsFromState(useInboxStore.getState()).find((r) => r.id === fromTree)?.serverCount).toBe(4);
    } finally {
      useInboxStore.setState({ sessions: {}, messages: {}, pagination: {}, clientState: {} as any, orgTree: null as any });
    }
  });
});

describe("warmRowsFromState: the decision queue", () => {
  // A decision row opens the asking session's transcript, which is often a
  // teammate's or a worker's that sits in no inbox and may have no store row.
  it("warms every asking session first, fetching the row when the store lacks it", async () => {
    const { warmRowsFromState } = await import("../inboxWarm");
    const me = "user1";
    const inbox = "jx7fffffffffffffffffffffffffffff";
    const held = "jx7ggggggggggggggggggggggggggggg";
    const absent = "jx7hhhhhhhhhhhhhhhhhhhhhhhhhhhhh";
    const ask = (id: string, conv: string, at: number) => ({ _id: id, conversation_id: conv, status: "pending", blocking: true, question: "Q?", options: [], asked_user_ids: [me], created_at: at });
    useInboxStore.setState({
      currentUser: { _id: me } as any,
      sessions: {
        [inbox]: { _id: inbox, session_id: "s", agent_type: "claude_code", message_count: 3, is_idle: true, has_pending: false, started_at: Date.now(), updated_at: Date.now(), title: "Mine" } as any,
        [held]: { _id: held, session_id: "t", agent_type: "claude_code", message_count: 9, user_id: "teammate", inbox_dismissed_at: Date.now(), started_at: Date.now(), updated_at: Date.now(), title: "Teammate's" } as any,
      },
      sessionDecisions: { d1: ask("d1", held, 1), d2: ask("d2", absent, 2) } as any,
      messages: {}, pagination: {},
      clientState: {} as any,
    });
    try {
      const rows = warmRowsFromState(useInboxStore.getState());
      const ids = rows.map((r) => r.id);
      expect(ids.slice(0, 2).sort()).toEqual([absent, held].sort());
      expect(rows.find((r) => r.id === held)?.serverCount).toBe(9);
      expect(rows.find((r) => r.id === absent)?.serverCount).toBeNull();
    } finally {
      useInboxStore.setState({ sessions: {}, sessionDecisions: {}, messages: {}, pagination: {}, clientState: {} as any, currentUser: null as any });
    }
  });
});

describe("startWarmLoop", () => {
  // A follower window gets its rows from the host's replication stream, not
  // from a feeder, and holds its own message cache. A row that lands after the
  // window mounted must still be warmed, or dismissing onto it shows a loader.
  it("warms a row that arrives in the store with no feeder push", async () => {
    const { startWarmLoop, WARM_COALESCE_MS } = await import("../inboxWarm");
    const id = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    useInboxStore.setState({ sessions: {}, messages: {}, pagination: {}, clientState: { ui: { inbox_view_mode: "recent" } } as any });
    const calls: string[] = [];
    const convex = {
      query: async (_fn: unknown, args: any) => {
        calls.push(String(args.conversation_id));
        return { page: [{ _id: "m1", role: "user", content: "hi", timestamp: 1 }], isDone: true };
      },
    };
    const stop = startWarmLoop(convex);
    try {
      expect(calls).toEqual([]);
      useInboxStore.setState({
        sessions: {
          [id]: { _id: id, session_id: "s", agent_type: "claude_code", message_count: 1, is_idle: true, has_pending: false, last_user_message: "hi", started_at: Date.now(), updated_at: Date.now(), title: "T" } as any,
        },
      });
      await new Promise((r) => setTimeout(r, WARM_COALESCE_MS + 200));
      expect(useInboxStore.getState().visualOrder().map((s) => String(s._id))).toContain(id);
      expect(calls).toContain(id);
      expect(useInboxStore.getState().messages[id]?.length).toBe(1);

      // The loop keeps running, and a second mount in the same window (the
      // layout and the sync hooks both mount it) shares it: unmounting one
      // leaves the other's loop alive.
      startWarmLoop(convex)();
      const id2 = "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      useInboxStore.setState({
        sessions: { ...useInboxStore.getState().sessions, [id2]: { ...useInboxStore.getState().sessions[id], _id: id2 } as any },
      });
      await new Promise((r) => setTimeout(r, WARM_COALESCE_MS + 200));
      expect(calls).toContain(id2);
    } finally {
      stop();
      useInboxStore.setState({ sessions: {}, messages: {}, pagination: {}, clientState: {} as any });
    }
  });

  // ct-112349: a pass starts only MAX_WARM_FETCHES fetches, so whatever Convex
  // answers together stays small. The rest of the plan must still drain, one
  // freed slot at a time, without waiting on a store change: these answers are
  // empty and write nothing, so only the refill can start the next fetch, and
  // it must not ask a row that just came back empty again.
  it("drains a plan larger than its slots, never holding more than MAX_WARM_FETCHES", async () => {
    const { startWarmLoop, MAX_WARM_FETCHES, WARM_COALESCE_MS } = await import("../inboxWarm");
    const ids = Array.from({ length: 10 }, (_, i) => `jx7d${String(i).padStart(28, "0")}`);
    const base = { session_id: "s", agent_type: "claude_code", message_count: 3, is_idle: true, has_pending: false, last_user_message: "hi", started_at: Date.now(), updated_at: Date.now(), title: "T" };
    useInboxStore.setState({
      sessions: Object.fromEntries(ids.map((id, i) => [id, { ...base, _id: id, session_id: `s${i}` }])) as any,
      messages: {}, pagination: {},
      clientState: { ui: { inbox_view_mode: "recent" } } as any,
    });
    const asked: string[] = [];
    let out = 0;
    let most = 0;
    const convex = {
      query: async (_fn: unknown, args: any) => {
        if (!args.conversation_id) return null;
        asked.push(String(args.conversation_id));
        most = Math.max(most, ++out);
        await new Promise((r) => setTimeout(r, 5));
        out--;
        return { page: [], isDone: true };
      },
    };
    const stop = startWarmLoop(convex);
    try {
      await new Promise((r) => setTimeout(r, WARM_COALESCE_MS / 2));
      expect(most).toBe(MAX_WARM_FETCHES);
      // Every row once: an empty answer is not asked again per freed slot.
      expect([...asked].sort()).toEqual(ids);
    } finally {
      stop();
      useInboxStore.setState({ sessions: {}, messages: {}, pagination: {}, clientState: {} as any });
    }
  });
});
