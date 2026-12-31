// What a flow's runner reads for a hand whose status row the server never got (ct-116837). jx7ehbr, 2026-12-22: its
// last message was a check started at 18:55:17Z; from 18:57:00 the server guessed needs_input from the quiet, on a row
// that read live through its daemon's own beat, and the run closed it.
import { afterEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

const CALL_AT = Date.parse("2026-12-22T18:55:17.574Z");

async function builder(newest: { activity?: { text: string; tool: string; at: number } }) {
  setSystemTime(new Date(CALL_AT));
  const w = await world({ machines: [{ id: "line4" }] });
  const id = await w.conv("builder", { owner_device_id: "line4", message_count: 61, last_message_role: "assistant", updated_at: CALL_AT, ...newest });
  const user_id = (await w.t.run((ctx) => ctx.db.get(id)))!.user_id;
  const readAt = async (at: string) => {
    const now = Date.parse(at);
    setSystemTime(new Date(now));
    // The daemon itself beats; only this session has no row.
    await w.t.run((ctx) => ctx.db.patch(user_id, { daemon_last_seen: now }));
    const { sessions } = await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, session_ids: [String(id)], show_all: true });
    const row = sessions.find((s: any) => String(s.id) === String(id));
    return { work_state: row?.work_state, is_live: row?.is_live, agent_status: row?.agent_status ?? null };
  };
  return { w, id, readAt, user_id };
}

test("a builder inside a foreground check reads working though the server has no status row for it", async () => {
  const { readAt } = await builder({ activity: { text: "Running a check", tool: "Bash", at: CALL_AT } });
  for (const at of ["2026-12-22T18:57:30Z", "2026-12-22T19:02:40Z"]) {
    expect(await readAt(at)).toEqual({ work_state: "working", is_live: true, agent_status: null });
  }
});

test("one that ended its turn, on a reply or by its daemon's word, still reads as waiting", async () => {
  const replied = await builder({ activity: { text: "Running a check", tool: "Bash", at: CALL_AT - 1_000 } });
  expect((await replied.readAt("2026-12-22T18:57:30Z")).work_state).toBe("needs_input");

  const settled = await builder({ activity: { text: "Running a check", tool: "Bash", at: CALL_AT } });
  await settled.w.t.run((ctx) => ctx.db.insert("managed_sessions", { session_id: "builder-row", user_id: settled.user_id, conversation_id: settled.id, pid: 1, started_at: CALL_AT, last_heartbeat: Date.parse("2026-12-22T18:57:20Z"), agent_status: "idle", agent_status_updated_at: CALL_AT + 1_000 }));
  expect(await settled.readAt("2026-12-22T18:57:30Z")).toEqual({ work_state: "needs_input", is_live: true, agent_status: "idle" });
});
