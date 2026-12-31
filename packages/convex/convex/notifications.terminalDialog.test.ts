import { describe, expect, test } from "bun:test";
import { performNeedsInputCheck } from "./notifications";
import { performTellParent } from "./workerSettle";
import { settledIdleWorld, withSessionPingsOn, type Rec } from "./notifications.needsInput.testkit";
import { scheduleAskCheck, waitStampsPatch } from "./lib/terminalDialog";
import { deliverSessionNotificationToParties } from "./lib/sessionNotify";
import { computeInboxSessions } from "./conversations";
import { cliSessionClassifier } from "./cliSessionClassifier";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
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
  const world = async (owner: Rec, message: Rec = ask(true), ids = ["conv1"], conv: Rec = {}, { model = true, pings = true } = {}) => {
    const w = settledIdleWorld({
      users: [pings ? withSessionPingsOn({ _id: "u1", notifications_enabled: true, push_token: "tok-u1" }) : { _id: "u1", notifications_enabled: true, notification_preferences: { session_idle: false } }, { _id: "bot1", is_bot: true }],
      extra: {
        teams: [{ _id: "team1", features: { org: true, ...(model ? { session_owners: true } : {}) } }],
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

  test("the same dialog on one machine: one alert and every row, until no session shows it", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1", "conv2", "conv3"]);
    for (const id of ["conv1", "conv2"]) await performNeedsInputCheck(ctx as any, { conversation_id: id });
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    expect([await bucket(tables), await bucket(tables, "conv2")]).toEqual(["questions", "questions"]);
    const first = tables.conversations[0];
    Object.assign(first, await waitStampsPatch(ctx as any, first, 2, [{ role: "user", timestamp: now }]), { message_count: 2 });
    // conv2 still shows it, so the alert that covers it stands for conv3 too.
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv3" });
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    for (const c of tables.conversations.slice(1, 3)) Object.assign(c, await waitStampsPatch(ctx as any, c, 2, [{ role: "user", timestamp: now }]), { message_count: 2 });
    Object.assign(first, await waitStampsPatch(ctx as any, first, 3, [{ ...ask(true), timestamp: now + 1 }]), { message_count: 3 });
    tables.messages.push({ _id: "again", conversation_id: "conv1", ...ask(true), timestamp: now + 1 });
    expect(await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).toEqual({ notified: true });
    expect(tables.dialog_alerts.map((r) => r.conversation_id)).toEqual(["conv1"]);
  });

  test("another machine or another dialog rings on its own", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1", "conv2", "conv3"]);
    Object.assign(tables.conversations[1], { owner_device_id: "mac-2" }, await waitStampsPatch(ctx as any, { user_id: "u1", owner_device_id: "mac-2" }, 1, [ask(true)]));
    Object.assign(tables.conversations[2], await waitStampsPatch(ctx as any, { user_id: "u1", owner_device_id: "mac-1" }, 1, [ask(true, "Use this API key?")]));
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

  test("a session codecast continues by itself still shows its dialog to a person: the continue is held behind it", async () => {
    for (const owner of Object.values(owned)) for (const kind of ["limit", "auth"]) {
      const { ctx, tables } = await world(owner, ask(true), ["conv1"], { pending_api_error: true, pending_api_error_kind: kind, recovery_until: now + 3_600_000 });
      expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).notified).toBe(true);
      expect(rung(tables)).toEqual([["u1", "conv1"]]);
      expect(["questions", "needs_input"]).toContain(await bucket(tables));
    }
  });

  test("two quiet hours later the dialog still asks on every surface, whatever the session had declared", async () => {
    const quiet = now - 2 * 3_600_000;
    for (const pin of [{}, { thread_state_status: "done", thread_state: "Shipped", thread_state_at: quiet }, { thread_state_status: "dormant", thread_state: "Waiting on CI", thread_state_at: quiet }]) for (const status of ["working", "idle", "stopped"]) {
      const { ctx, tables } = await world(owned.nobody, ask(true), ["conv1"], pin);
      Object.assign(tables.conversations[0], { updated_at: quiet });
      Object.assign(tables.managed_sessions[0], { agent_status: status, agent_status_updated_at: quiet, last_heartbeat: Date.now() });
      const asks = status !== "stopped", conv = tables.conversations[0];
      const cli = await cliSessionClassifier(ctx as any, Date.now()).rowFields(conv);
      const { sessions } = await computeInboxSessions({ db: makeFakeDb(JSON.parse(JSON.stringify(tables))) } as any, "u1" as any, { projection: true });
      const row: any = sessions.find((s: any) => s._id === "conv1");
      const verdict = await deriveConversationVerdict(ctx as any, conv, tables.managed_sessions[0], Date.now());
      expect([cli.awaiting_input, row.awaiting_input, verdict.awaitingInput]).toEqual([asks, asks, asks]);
      if (asks) expect([cli.work_state, row.bucket, verdict.state]).toEqual(["needs_input", "questions", "needs_input"]);
    }
  });

  test("a process that stopped takes its dialog with it", async () => {
    const { ctx, tables } = await world(owned.role);
    Object.assign(tables.managed_sessions[0], { agent_status: "stopped", agent_status_updated_at: now });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(tables.conversations[0].dialog_key).toBeUndefined();
  });

  // Whoever starts or owns the session, with the owners model on or off, and
  // whether or not its person takes these alerts: one side hears a dialog.
  // `lead` is the agent session that hears it when no person can be reached.
  const kinds: Record<string, { owner: Rec; lead?: string }> = {
    "a session of my own": { owner: {} },
    "a pinned session": { owner: { inbox_pinned_at: 1 } },
    "a role's session": { owner: { org_role_id: "role_r" }, lead: "standing_r" },
    "a role's session run by an agent account": { owner: { org_role_id: "role_r", user_id: "bot1", role_started: true }, lead: "standing_r" },
    "a worker": { owner: { is_subagent: true, parent_conversation_id: "parent", spawned_by_conversation_id: "parent" }, lead: "parent" },
    "a role's worker": { owner: { is_subagent: true, parent_conversation_id: "parent", spawned_by_conversation_id: "parent", org_role_id: "role_r" }, lead: "either" },
    "a session an agent spawned": { owner: { spawned_by_conversation_id: "parent", agent_name: "worker" } },
    "a trigger's run": { owner: { agent_task_id: "task1" } },
  };
  for (const [kind, { owner, lead }] of Object.entries(kinds)) for (const model of [true, false]) for (const pings of [true, false]) for (const status of ["idle", "permission_blocked"]) {
    for (const settlesFirst of [false, true]) test(`${kind}, owners model ${model ? "on" : "off"}, alerts ${pings ? "on" : "off"}, ${status}, ${settlesFirst ? "settle" : "check"} first: exactly one side hears it`, async () => {
      const { ctx, tables } = await world(owner, ask(true), ["conv1"], {}, { model, pings });
      Object.assign(tables.managed_sessions[0], { agent_status: status, agent_status_updated_at: now - 60_000 });
      const check = () => performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      const settle = () => performTellParent(ctx as any, { conversation_id: "conv1" as any });
      for (const step of settlesFirst ? [settle, check, settle, check] : [check, settle, check, settle]) await step();
      const agents = tables.pending_messages.map((m) => String(m.conversation_id));
      const people = rung(tables).filter(([who]) => who === "u1");
      const listed = model && !!lead && tables.conversations[0].wait_up_at != null;
      const ownCard = !lead && (await bucket(tables)) === "questions";
      expect(people.length > 0 || listed || ownCard).toBe(agents.length === 0);
      expect(agents.length).toBeLessThanOrEqual(1);
      if (agents.length && lead !== "either") expect(agents).toEqual([lead!]);
      if (pings && owner.user_id !== "bot1") expect(people).toEqual([["u1", "conv1"]]);
      expect(rung(tables).some(([who]) => who === "bot1")).toBe(false);
    });
  }

  const watch = (t: Record<string, Rec[]>, user: string, id: string) => (t.entity_subscriptions ??= []).push({ _id: `w_${user}_${id}`, user_id: user, entity_type: "conversation", entity_id: id, notify: "needs_input" });

  test("someone who watches one of the sessions gets one alert for the dialog too, whichever is checked first", async () => {
    for (const ids of [["conv1", "conv2"], ["conv2", "conv1"]]) {
      const { ctx, tables } = await world(owned.role, ask(true), ["conv1", "conv2"]);
      watch(tables, "u1", "conv1");
      for (const id of ids) await performNeedsInputCheck(ctx as any, { conversation_id: id });
      expect(rung(tables)).toEqual([["u1", ids[0]]]);
    }
  });

  for (const pings of [true, false]) test(`a watched worker, owners model off, alerts ${pings ? "on" : "off"}: one side hears it, once, whichever runs first`, async () => {
    for (const settlesFirst of [true, false]) {
      const { ctx, tables, scheduled } = await world({ is_subagent: true, parent_conversation_id: "parent", spawned_by_conversation_id: "parent" }, ask(true), ["conv1"], {}, { model: false, pings });
      watch(tables, "u1", "conv1");
      const check = () => performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      const settle = () => performTellParent(ctx as any, { conversation_id: "conv1" as any });
      await (settlesFirst ? settle : check)();
      const first = tables.notifications.map((n) => n._id), sent = scheduled.length;
      for (const step of [check, settle, check]) await step();
      expect(tables.notifications.map((n) => n._id)).toEqual(first);
      expect(rung(tables)).toEqual(pings ? [["u1", "conv1"]] : []);
      if (pings) expect(scheduled.length).toBe(sent);
      expect(tables.pending_messages.map((m) => m.conversation_id)).toEqual(pings ? [] : ["parent"]);
    }
  });

  test("a person on \"only my top priorities\" keeps a worker's dialog only where their inbox lists it", async () => {
    for (const model of [true, false]) {
      const { ctx, tables } = await world({ is_subagent: true, parent_conversation_id: "parent", spawned_by_conversation_id: "parent" }, ask(true), ["conv1"], {}, { model });
      tables.users[0].priority_focus = [{ workspace: "team:team1", top: 1 }];
      await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
      await performTellParent(ctx as any, { conversation_id: "conv1" as any });
      expect(tables.pending_messages.map((m) => m.conversation_id)).toEqual(model ? [] : ["parent"]);
      expect(tables.notifications.map((n) => n.quiet)).toEqual(model ? [true] : []);
      if (!model) expect(tables.pending_messages[0].content).toContain(`Dialog on Studio Mac: ${question}`);
      if (model) expect(await bucket(tables)).toBe("questions");
    }
  });

  test("an older message landing late does not end it; a newer one does", async () => {
    const { ctx, tables } = await world(owned.role);
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    const conv = tables.conversations[0];
    Object.assign(conv, await waitStampsPatch(ctx as any, conv, 3, [{ role: "assistant", timestamp: now - 20_000 }, { role: "assistant", timestamp: now - 10_000 }]), { message_count: 3 });
    tables.messages.push({ _id: "late", conversation_id: "conv1", role: "assistant", content: "Older words", timestamp: now - 10_000 });
    expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).reason).toBe("dup");
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    expect(tables.pending_messages).toEqual([]);
    expect(await bucket(tables)).toBe("questions");
    expect(await waitStampsPatch(ctx as any, conv, 4, [{ role: "assistant", timestamp: now }])).toMatchObject({ dialog_key: undefined, wait_up_at: undefined });
  });

  test("another alert on the session is neither held back by the dialog's nor taken for it", async () => {
    const error = (ctx: any, conv: Rec) => deliverSessionNotificationToParties(ctx, conv as any, "session_error", "Switch account?", "Sessions are parked on a usage limit.");
    const after = await world(owned.role);
    await performNeedsInputCheck(after.ctx as any, { conversation_id: "conv1" });
    expect(await error(after.ctx, after.tables.conversations[0])).toBe(true);
    const before = await world(owned.role, ask(true), ["conv1", "conv2"]);
    expect(await error(before.ctx, before.tables.conversations[0])).toBe(true);
    await performNeedsInputCheck(before.ctx as any, { conversation_id: "conv2" });
    expect(rung(before.tables)).toEqual([["u1", "conv1"], ["u1", "conv2"]]);
  });

  test("a card sent again for a dialog already open is stamped then; a closed one is not", async () => {
    const { ctx, tables } = await world(owned.role);
    const conv = tables.conversations[0];
    const bare = () => { for (const k of Object.keys(conv)) if (k.startsWith("dialog_")) delete conv[k]; };
    bare();
    await scheduleAskCheck(ctx as any, "conv1" as any);
    expect(conv).toMatchObject({ dialog_count: 1, dialog_machine: "Studio Mac", dialog_at: now - 5_000 });
    await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" });
    expect(rung(tables)).toEqual([["u1", "conv1"]]);
    bare();
    tables.messages.push({ _id: "m2", conversation_id: "conv1", role: "user", content: "", timestamp: now });
    await scheduleAskCheck(ctx as any, "conv1" as any);
    expect(conv.dialog_key).toBeUndefined();
  });

  test("a stashed session's dialog brings it back and rings", async () => {
    const { ctx, tables } = await world(owned.role, ask(true), ["conv1"], { inbox_stashed_at: now - 1_000 });
    expect((await performNeedsInputCheck(ctx as any, { conversation_id: "conv1" })).notified).toBe(true);
    expect(tables.conversations[0].inbox_stashed_at).toBeUndefined();
    expect(await bucket(tables)).toBe("questions");
  });
});
