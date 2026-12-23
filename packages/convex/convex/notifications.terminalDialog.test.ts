import { describe, expect, test } from "bun:test";
import { performNeedsInputCheck } from "./notifications";
import { performTellParent } from "./workerSettle";
import { settledIdleWorld, withSessionPingsOn, type Rec } from "./notifications.needsInput.testkit";
import { waitStampsPatch } from "./lib/terminalDialog";
import { computeInboxSessions } from "./conversations";
import { makeFakeDb } from "./testDb";

// A terminal's own dialog on a session an agent owns: every agent message is
// held behind it, so it goes to the session's people, who are rung once per
// dialog and machine. Told from an agent's question by its mark alone.
describe("a terminal dialog on an agent-owned session", () => {
  const now = Date.now();
  const question = "Do you trust the files in this folder?";
  const ask = (terminalDialog: boolean, text = question) => ({
    role: "assistant", content: "", timestamp: now - 5_000,
    tool_calls: [{ id: "auq", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: text, options: [{ label: "Yes" }, { label: "No" }], ...(terminalDialog && { terminalDialog }) }] }) }],
  });
  const owned: Record<string, Rec> = {
    role: { org_role_id: "role_r" },
    worker: { parent_conversation_id: "parent" },
    nobody: {},
  };

  /** One session per entry, each showing `message`. */
  const world = async (owner: Rec, message = ask(true), ids = ["conv1"], conv: Rec = {}) => {
    const w = settledIdleWorld({
      users: [withSessionPingsOn({ _id: "u1", notifications_enabled: true, push_token: "tok-u1" })],
      extra: {
        teams: [{ _id: "team1", features: { org: true, session_owners: true } }],
        team_memberships: [{ _id: "tm1", user_id: "u1", team_id: "team1", role: "admin", joined_at: 1, visibility: "full" }],
        org_roles: [{ _id: "role_r", handle: "growth", name: "Growth lead", status: "active", team_id: "team1", anchor_id: "anchor_r", reports_to: { kind: "user", user_id: "u1" } }],
        anchors: [{ _id: "anchor_r", conversation_id: "standing_r", status: "active" }],
        devices: [{ _id: "d1", user_id: "u1", device_id: "mac-1", label: "Studio Mac" }],
        agent_tasks: [], pending_messages: [], session_owners: [], dialog_alerts: [],
      },
    });
    const { tables, ctx } = w;
    const base = tables.conversations[0], session = tables.managed_sessions[0];
    tables.conversations = [];
    tables.managed_sessions = [];
    tables.messages = [];
    for (const id of ids) {
      const row: Rec = { ...base, _id: id, short_id: `jx7${id}`, team_id: "team1", is_private: false, message_count: 1, started_at: now - 60_000, updated_at: now - 5_000, owner_device_id: "mac-1", ...owner, ...conv };
      Object.assign(row, await waitStampsPatch(ctx as any, row, 1, [message]));
      tables.conversations.push(row);
      tables.managed_sessions.push({ ...session, _id: `ms_${id}`, conversation_id: id, session_id: `sess-${id}`, agent_status: "working", agent_status_updated_at: now - 6_000 });
      tables.messages.push({ _id: `m_${id}`, conversation_id: id, ...message });
    }
    const agent = { user_id: "u1", status: "active", team_id: "team1", message_count: 40, updated_at: now - 60_000, started_at: now - 3_600_000 };
    tables.conversations.push({ _id: "standing_r", title: "growth lead", standing_role_id: "role_r", anchor_id: "anchor_r", persistent: true, ...agent }, { _id: "parent", title: "Lead session", ...agent });
    return w;
  };
  const rung = (t: Record<string, Rec[]>) => t.notifications.map((n) => [String(n.recipient_user_id), String(n.conversation_id)]);
  const bucket = async (t: Record<string, Rec[]>, id = "conv1") => {
    const db = makeFakeDb(JSON.parse(JSON.stringify(t)));
    const { sessions } = await computeInboxSessions({ db } as any, "u1" as any, { projection: true });
    return (sessions.find((s: any) => s._id === id) as any)?.bucket;
  };

  for (const [who, owner] of Object.entries(owned)) test(`${who}: its person is rung with the machine named, the row files under questions, no agent is woken`, async () => {
    const { ctx, tables } = await world(owner);
    expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).notified).toBe(true);
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    expect(tables.notifications[0].message).toBe(`Dialog on Studio Mac: ${question}`);
    expect(tables.pending_messages).toEqual([]);
    expect(await bucket(tables)).toBe("questions");
  });

  test("an agent's own question goes to its agent owner first, whatever it says", async () => {
    for (const who of ["role", "worker"]) {
      const { ctx, tables } = await world(owned[who], ask(false));
      expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).reason).toBe("agent_owner");
      expect(rung(tables)).toEqual([]);
      expect(tables.conversations[0].wait_up_at).toBeUndefined();
      expect(tables.conversations[0].dialog_key).toBeUndefined();
    }
  });

  test("a worker's settle does not wake its parent while the dialog is open", async () => {
    const { ctx, tables } = await world({ ...owned.worker, is_subagent: true });
    Object.assign(tables.managed_sessions[0], { agent_status: "idle", agent_status_updated_at: now - 60_000 });
    await performTellParent(ctx as any, { conversation_id: "conv1" as any, status_ts: now - 60_000 } as any);
    expect(tables.pending_messages).toEqual([]);
  });

  test("two sessions with the same dialog on one machine: one alert, both rows; the next alert waits for the first to close", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1", "conv2", "conv3"]);
    for (const id of ["conv1", "conv2"]) await performNeedsInputCheck(ctx as any, { conversation_id: id });
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    expect([await bucket(tables), await bucket(tables, "conv2")]).toEqual(["questions", "questions"]);
    const first = tables.conversations[0];
    Object.assign(first, await waitStampsPatch(ctx as any, first, 2, [{ role: "user", timestamp: now }]), { message_count: 2 });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv3" });
    expect(rung(tables)).toEqual([["u1", "conv1"], ["u1", "conv3"]]);
  });

  test("another machine or another dialog rings on its own", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1", "conv2", "conv3"]);
    Object.assign(tables.conversations[1], { owner_device_id: "mac-2" }, await waitStampsPatch(ctx as any, { ...tables.conversations[1], owner_device_id: "mac-2" }, 1, [ask(true)]));
    Object.assign(tables.conversations[2], await waitStampsPatch(ctx as any, tables.conversations[2], 1, [ask(true, "Use this API key?")]));
    for (const id of ["conv1", "conv2", "conv3"]) await performNeedsInputCheck(ctx as any, { conversation_id: id });
    expect(rung(tables).length).toBe(3);
  });

  test("closing it takes the row out of Needs You, however it was closed", async () => {
    const { ctx, tables } = await world(owned.role);
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(await bucket(tables)).toBe("questions");
    const closing = { role: "user", content: "", timestamp: now, tool_results: [{ tool_use_id: "auq", content: "Closed in the terminal" }] };
    const conv = tables.conversations[0];
    Object.assign(conv, await waitStampsPatch(ctx as any, conv, 2, [closing]), { message_count: 2, last_message_role: "user", updated_at: now });
    tables.messages.push({ _id: "m2", conversation_id: "conv1", ...closing });
    expect(conv.dialog_key).toBeUndefined();
    expect(conv.wait_up_at).toBeUndefined();
    expect(["questions", "needs_input"]).not.toContain(await bucket(tables));
  });

  test("an idle or parked session still shows it, and a resume that opened on it still rings", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1"], { thread_state_status: "dormant", thread_state: "Waiting on CI", thread_state_at: now - 1_000 });
    Object.assign(tables.managed_sessions[0], { agent_status: "idle", agent_status_boundary: true });
    expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).notified).toBe(true);
    expect(await bucket(tables)).toBe("questions");
  });

  test("a process that stopped takes its dialog with it", async () => {
    const { ctx, tables } = await world(owned.role);
    Object.assign(tables.managed_sessions[0], { agent_status: "stopped", agent_status_updated_at: now });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(tables.conversations[0].dialog_key).toBeUndefined();
  });
});
