// The rows the perf benches seed the store with (harness.tsx): sessions, one
// conversation's messages and owners reads, all built from an index so every run
// and every ref measures the same cache. Plain data: no DOM, no store.

export const ME = "user_perf";
// The inbox reads the real clock (it drops sessions untouched for 30 days), so
// this cache is dated from the start of the previous hour: every heartbeat is an
// hour old wherever in the hour a run starts (from this hour, runs in its first
// minutes saw sessions live: 57 cards, not 51). /priorities keeps a fixed date
// for the sessions it does not link (prioritiesHarness), as its counts were.
export const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
export const PRIORITIES_SESSIONS_AT = Date.UTC(2026, 10, 7, 12);
export const convId = (i: number) => `jx7${String(i).padStart(29, "0")}`;

export function sessionRows(n: number, at = now): Record<string, any> {
  const out: Record<string, any> = {};
  for (let i = 0; i < n; i++) {
    const id = convId(i);
    out[id] = {
      _id: id, session_id: `s-${i}`, title: `Session ${i}: ${["fix the sync race", "ship the inbox", "profile typing", "review the diff"][i % 4]}`,
      user_id: i % 7 ? ME : "user_teammate", agent_type: i % 13 ? "claude_code" : "codex",
      status: i % 9 ? "completed" : "active", is_idle: i % 9 !== 0, agent_status: i % 9 ? "idle" : "working",
      message_count: 200 + (i % 50), updated_at: at - i * 60_000, started_at: at - i * 120_000, last_heartbeat: at,
      project_path: `/src/p${i % 40}`, git_branch: "main",
      // Structured overlay facts on some rows, so a payload carries objects
      // the overlay must compare by value.
      ...(i % 11 === 0 ? { activity: { text: `editing file${i}.ts`, tool: "Edit", at: at - i * 1000 } } : {}),
      ...(i % 17 === 0 ? { open_tasks: [{ id: `task-${i}`, kind: "background", started_at: at - 600_000, tool_use_id: `tool-${i}`, description: "Watch the build", command: "sleep 60" }] } : {}),
    };
  }
  return out;
}

// One exchange: a prompt, then an answer of markdown with a list and a code
// fence, the shape most transcript rows have.
export function messages(conv: string, n: number): any[] {
  const out: any[] = [];
  for (let i = 0; i < n; i++) {
    const user = i % 2 === 0;
    out.push({
      _id: `${conv.slice(0, 20)}m${String(i).padStart(11, "0")}`, conversation_id: conv, role: user ? "user" : "assistant",
      timestamp: now - (n - i) * 30_000,
      content: user
        ? `Prompt ${i}: look at the sync layer and tell me why the inbox jumps when a session finishes.`
        : `## Answer ${i}\n\nThe jump comes from **two writes** in one frame:\n\n- the placement clock\n- the liveness hold\n\n\`\`\`ts\nexport function settle(rows: Row[]) {\n  return rows.filter((r) => r.idle).map((r) => r.id);\n}\n\`\`\`\n\nLast line of answer ${i} in ${conv.slice(-6)}.`,
    });
  }
  return out;
}

// An owners read (sessionOwnership.listOwnersFor's shape) for session i: the
// viewer, a teammate on every third, a role on every fifth.
export const ROLE_ID = "jd7perfrole00000000000000000000";
export function ownersRead(i: number) {
  const id = convId(i);
  const people = [{ user_id: ME, name: "Perf", email: null, added_by: ME, added_at: now - i * 1000 }];
  if (i % 3 === 0) people.push({ user_id: "user_teammate", name: "Teammate", email: null, added_by: ME, added_at: now - i * 1000 + 1 });
  return {
    session_owners: true, conversation_id: id, people,
    role: i % 5 === 0 ? { role_id: ROLE_ID, short_id: "or-1", handle: "evals", name: "Eval Suite lead" } : null,
    parent_session: null, implicit_starter: null, starter_id: ME, role_started: false, can_edit: true, owners_changed_at: now - i * 1000,
  };
}
