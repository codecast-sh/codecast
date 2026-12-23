// A fake server's inbox row for a session the run asked to stop, as the real one shows it once its machine has answered
// (convex lib/stopRecord.ts): the runner starts nothing in that session's place before it reads this.
type Call = { route: string; body: any };

export function rowAfterKill<T extends { id: string }>(calls: readonly Call[], row: T): T {
  const kill = calls.find((c) => c.route === "/cli/sessions/kill" && c.body.session === row.id);
  if (!kill) return { stopped: null, ...row };
  return { ...row, is_live: false, stopped: { at: Date.now(), cause: "cli:kill", by: null, run_id: kill.body.run_id ?? null, gone_at: Date.now(), machine_away: false } };
}

// When none of the named ids resolve, inboxForCLI returns the caller's ordinary inbox.
export function unresolvedInbox() {
  return { sessions: Array.from({ length: 5 }, (_, i) => ({
    id: "jx7other" + i, message_count: 8, work_state: i ? "working" : "done", is_live: !!i,
    agent_status: i ? "working" : "stopped", is_killed: !i,
    stopped: i ? null : { at: 1, by: "Other", gone_at: 2, cause: "cli:kill" },
  })) };
}
