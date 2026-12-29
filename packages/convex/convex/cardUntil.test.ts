// A card's own time (shared/contracts/decisionUntil.ts): what an ask and an edit store, which edits send it back to its
// readers, who hears that there is less time, and who is told once it has passed. The time never closes or answers it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { teamMayRead } from "./lib/decisionAccess";
import { answerBubbleShape } from "./lib/decisionAnswerBubble";
import { allModules } from "./testModules.testkit";
import { UNCONFIRMED_DELIVERY_REASON } from "@codecast/shared/contracts";

setDefaultTimeout(60_000);

const api = anyApi as any;
const TOKEN = "a".repeat(64);
const HOUR = 3_600_000;
const then = "The booking lapses.";
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
});

async function world(opts: { until?: object; asker?: Record<string, unknown>; holder?: boolean; role?: boolean; card?: Record<string, unknown> } = {}) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const ana = await ctx.db.insert("users", { name: "Ana", timezone: "America/New_York" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: now, invite_code: "x", features: { org: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: now, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const conv = (extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id: ana, team_id: team, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 3, is_private: false, status: "active", project_path: "/repo", ...extra } as any);
    const asker = await conv({ session_id: "s-ask", short_id: "jx7ask1", title: "Booking a room", ...opts.asker });
    const task = await ctx.db.insert("tasks", { short_id: "ct-9", title: "Room", status: "in_progress", task_type: "task", priority: "medium", source: "human", user_id: ana, team_id: team, workspace: `team:${team}`, created_at: now, updated_at: now } as any);
    const holder = opts.holder ? await conv({ session_id: "s-hold", short_id: "jx7hold", active_task_id: task }) : null;
    if (holder) await ctx.db.patch(task, { conversation_ids: [holder], assigned_conversation_id: holder } as any).catch(() => {});
    if (opts.role) await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: team, host_user_id: ana, name: "Release Captain", handle: "release", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ana }, status: "active", created_by: ana, created_at: now, updated_at: now } as any);
    const card = await ctx.db.insert("session_decisions", {
      conversation_id: asker, session_id: "s-ask", user_id: ana, short_id: "sd-1", question: "Which room?", options: [{ label: "One" }, { label: "Two" }],
      blocking: true, status: "pending", check_version: 1, report_slug: "Page01", readers: [], checks: [], task_id: task, team_id: team, asked_user_ids: [ana],
      created_at: now - 5 * HOUR, updated_at: now - 5 * HOUR, ...(opts.until ? { until: opts.until } : {}), ...opts.card,
    } as any);
    await ctx.db.insert("decision_inbox", { decision_id: card, user_id: ana, status: "pending", created_at: now - 5 * HOUR } as any);
    return { ana, team, task, asker, holder, card };
  });
  const all = (table: string) => t.run((ctx: any) => ctx.db.query(table).collect()) as Promise<any[]>;
  const card = () => t.run((ctx: any) => ctx.db.get(ids.card)) as Promise<any>;
  const edit = (args: object) => t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask", ...args }) as Promise<any>;
  const sweep = () => t.mutation(api.hiddenCards.tellHiddenCards, {}) as Promise<any>;
  const sent = async () => (await all("pending_messages")).filter((m) => String(m.client_id ?? "").startsWith("card-until:"));
  // The daemon hands a queued message to its session.
  const arrive = () => t.run(async (ctx: any) => { for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.patch(m._id, { status: "delivered", delivered_at: Date.now() }); });
  const notices = async () => (await all("notifications")).filter((n) => n.type === "decision_time_moved");
  return { t, now, ...ids, cardId: ids.card, card, all, edit, sweep, sent, arrive, notices };
}
const DEAD = { inbox_killed_at: 1 };

describe("an ask", () => {
  test("stores the time and the sentence, refuses a past one, and asked again without one keeps it", async () => {
    const w = await world();
    const ask = (until?: object) => w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s-ask", question: "Which day?", options: [{ label: "Mon" }, { label: "Tue" }], context_md: "Why.", ...(until ? { until } : {}) }) as Promise<any>;
    expect((await ask({ at: w.now - 1 })).error).toContain("already passed");
    const at = w.now + 5 * HOUR;
    const asked = await ask({ at, then });
    expect(asked.error).toBeUndefined();
    const row = () => w.t.run((ctx: any) => ctx.db.get(asked.id)) as Promise<any>;
    expect((await row()).until).toEqual({ at, then });
    await ask();
    expect((await row()).until).toEqual({ at, then });
    // Asked again once it has passed: a new ask, never one that arrives late.
    await w.t.run((ctx: any) => ctx.db.patch(asked.id, { until: { at: w.now - HOUR, then, told: { to: "asker", at: w.now } } }));
    await ask();
    expect((await row()).until).toBeUndefined();
    await ask({ at, then });
    const shown = await w.t.mutation(api.sessionDecisions.listForSession, { api_token: TOKEN, session_id: "s-ask" }) as any;
    expect(shown.decisions.find((d: any) => d.id === asked.id).until).toEqual({ at, then });
  });
});

describe("an edit", () => {
  test("a later time alone keeps the card with its person, remembers the old time, and rings nobody", async () => {
    const w = await world();
    const at = w.now + HOUR;
    await w.t.run((ctx: any) => ctx.db.patch(w.cardId, { until: { at, then } }));
    const res = await w.edit({ until: { at: at + HOUR }, check: true });
    expect(res).toMatchObject({ status: "pending" });
    expect(res.reread).toBeUndefined();
    expect(await w.card()).toMatchObject({ status: "pending", check_version: 1, until: { at: at + HOUR, then, moved_from: at } });
    expect(await w.notices()).toHaveLength(0);
  });

  test("an earlier time keeps it there too and tells its person both times, in their zone", async () => {
    const at = Date.UTC(2030, 0, 7, 22, 0); // 5 PM in New York
    const w = await world({ until: { at, then } });
    expect((await w.edit({ until: { at: at - 2 * HOUR } })).status).toBe("pending");
    const [note, ...more] = await w.notices();
    expect(more).toHaveLength(0);
    expect(note).toMatchObject({ recipient_user_id: w.ana, actor_name: "Booking a room", link: "/decisions/sd-1", message: 'needs an answer by Mon, Jan 7, 3:00 PM EST, moved from Mon, Jan 7, 5:00 PM EST: "Which room?"' });
  });

  test("a first time on a card already with its person tells them, and a card nobody was asked yet tells nobody", async () => {
    const w = await world();
    await w.edit({ until: { at: w.now + HOUR, then } });
    expect((await w.notices())[0].message).not.toContain("moved from");
    // Without the sentence the card shows nothing yet, so there is nothing to tell.
    const bare = await world();
    expect((await bare.edit({ until: { at: bare.now + HOUR } })).status).toBe("pending");
    expect(await bare.notices()).toHaveLength(0);
    const unasked = await world({ card: { status: "checking" } });
    await unasked.t.run(async (ctx: any) => { for (const i of await ctx.db.query("decision_inbox").collect()) await ctx.db.delete(i._id); });
    await unasked.edit({ until: { at: unasked.now + HOUR, then } });
    expect(await unasked.notices()).toHaveLength(0);
  });

  test("a changed sentence is wording: the card is read again", async () => {
    const at = Date.now() + HOUR;
    const w = await world({ until: { at, then } });
    expect(await w.edit({ until: { at, then: "Nothing changes." }, check: true })).toMatchObject({ status: "checking", reread: true });
    expect(await w.card()).toMatchObject({ status: "checking", check_version: 2, until: { at, then: "Nothing changes." } });
  });

  test("an earlier time with changed words tells the person the new question and that it is being read", async () => {
    const at = Date.now() + 5 * HOUR;
    const w = await world({ until: { at, then } });
    expect((await w.edit({ question: "Which room and day?", until: { at: at - HOUR }, check: true })).status).toBe("checking");
    const [note] = await w.notices();
    expect(note.message).toContain('"Which room and day?"');
    expect(note.message).toContain("back in the queue once they are read");
  });

  test("a time taken off reaches a page that already holds the card", async () => {
    const w = await world({ until: { at: Date.now() + HOUR } });
    await w.edit({ until: null });
    const page = await w.t.withIdentity({ subject: `${w.ana}|s` }).query(api.sessionDecisions.getWithDoc, { decision_id: "sd-1" }) as any;
    expect(page.decision.until).toBeNull();
  });

  test("a number past what a date can hold is refused, on an ask and on an edit", async () => {
    const w = await world();
    const ask = await w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s-ask", question: "Which day?", options: [{ label: "Mon" }, { label: "Tue" }], context_md: "Why.", until: { at: 99999999999999999 } }) as any;
    expect(ask.error).toContain("is not a time");
    expect((await w.edit({ until: { at: 99999999999999999 } })).error).toContain("is not a time");
    expect((await w.card()).until).toBeUndefined();
  });

  test("taking a bare time off moves nothing else; a time already past is refused", async () => {
    const w = await world({ until: { at: Date.now() + HOUR } });
    expect((await w.edit({ until: { at: w.now - 1 } })).error).toContain("already passed");
    expect((await w.edit({ until: null })).status).toBe("pending");
    expect((await w.card()).until).toBeUndefined();
  });
});

describe("once the time passes", () => {
  const past = () => ({ at: Date.now() - HOUR, then });

  test("the asking session is told once, and only then does the card say so; it stays open", async () => {
    const w = await world({ until: past() });
    expect((await w.sweep()).passed).toEqual(["sd-1"]);
    const [line, ...more] = await w.sent();
    expect(more).toHaveLength(0);
    expect(String(line.conversation_id)).toBe(String(w.asker));
    expect(line.content).toContain("has passed");
    expect(line.content).toContain('happens without an answer: "The booking lapses."');
    expect(line.content).toContain("cast decide edit sd-1 --until");
    expect(line.content).toContain("nobody chose anything");
    // Sent is not heard: the card claims nothing until the message arrived, and is not sent it twice.
    expect((await w.card()).until.told).toBeUndefined();
    await w.sweep();
    expect((await w.card()).until.told).toBeUndefined();
    await w.arrive();
    await w.sweep();
    expect(await w.card()).toMatchObject({ status: "pending", until: { told: { to: "asker" } } });
    expect((await w.sweep()).passed).toEqual([]);
    expect(await w.sent()).toHaveLength(1);
    expect((await w.all("decision_inbox"))[0].status).toBe("pending");
  });

  test("a new time that passes is told about again", async () => {
    const w = await world({ until: past() });
    await w.sweep();
    await w.arrive();
    await w.sweep();
    expect((await w.card()).until.told.to).toBe("asker");
    await w.edit({ until: { at: Date.now() + HOUR } });
    expect((await w.card()).until.told).toBeUndefined();
    expect((await w.sweep()).passed).toEqual([]);
    await w.t.run(async (ctx: any) => { const c = await ctx.db.get(w.cardId); await ctx.db.patch(w.cardId, { until: { ...c.until, at: Date.now() - 1 } }); });
    expect((await w.sweep()).passed).toEqual(["sd-1"]);
    expect(await w.sent()).toHaveLength(2);
  });

  test("a gone asker: another live session on its task hears, told whose card it is", async () => {
    const w = await world({ until: past(), asker: DEAD, holder: true });
    await w.sweep();
    const [line] = await w.sent();
    expect(String(line.conversation_id)).toBe(String(w.holder));
    expect(line.content).toContain("--session jx7ask1");
    expect(line.content).toContain("cast decide cancel sd-1 --note");
    expect(line.content).toContain("cast decide show sd-1");
    await w.arrive();
    await w.sweep();
    expect((await w.card()).until.told.to).toBe("holder");
  });

  test("a moved time retires the queued old wake before the session can claim it", async () => {
    const w = await world({ until: past() });
    await w.t.run((ctx: any) => ctx.db.patch(w.asker, { owner_device_id: "laptop" }));
    await w.sweep();
    const [old] = await w.sent();
    expect(old.status).toBe("pending");
    expect((await w.edit({ until: { at: Date.now() + HOUR } })).error).toBeUndefined();
    expect((await w.sent())[0].status).toBe("cancelled");
    const claimed = await w.t.mutation(api.pendingMessages.claimPendingMessageForDelivery, { api_token: TOKEN, message_id: old._id, conversation_id: old.conversation_id, device_id: "laptop", use: "paste" });
    expect(claimed).toBeNull();
  });

  test("clearing the time and answering both retire a queued deadline wake", async () => {
    for (const answer of [false, true]) {
      const w = await world({ until: past() });
      await w.sweep();
      const [old] = await w.sent();
      const result = answer
        ? await w.t.mutation(api.sessionDecisions.answer, { api_token: TOKEN, decision_id: "sd-1", answer_index: 0 }) as any
        : await w.edit({ until: null });
      expect(result.error).toBeUndefined();
      expect((await w.sent()).find((m) => m._id === old._id)?.status).toBe("cancelled");
    }
  });

  test("an in-flight old wake cannot be retired, so it asks the receiver to verify the current card", async () => {
    const w = await world({ until: past() });
    await w.sweep();
    const [old] = await w.sent();
    await w.t.run((ctx: any) => ctx.db.patch(old._id, { delivery_status: "claimed", active_delivery_attempt_id: "attempt" }));
    expect((await w.edit({ until: { at: Date.now() + HOUR } })).error).toBeUndefined();
    const [line] = await w.sent();
    expect(line.status).toBe("pending");
    expect(line.content).toContain("cast decide show sd-1");
    expect(line.content).toContain("current answer-by time");
    expect((await w.card()).until.at).toBeGreaterThan(Date.now());
  });

  test("an ask again and a withdrawal each retire the old deadline wake", async () => {
    for (const settle of [false, true]) {
      const w = await world({ until: past() });
      await w.sweep();
      const [old] = await w.sent();
      const result = settle
        ? await w.t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask" }) as any
        : await w.t.mutation(api.sessionDecisions.ask, { api_token: TOKEN, session_id: "s-ask", question: "Which room?", options: [{ label: "One" }, { label: "Two" }], context_md: "Why." }) as any;
      expect(result.error).toBeUndefined();
      expect((await w.sent()).find((m) => m._id === old._id)?.status).toBe("cancelled");
    }
  });

  test("the fallback holder can withdraw a run card with a note, and the run stops", async () => {
    const w = await world({ until: past(), asker: DEAD, holder: true, card: { run: { argv: ["true"] } } });
    const run = await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("workflow_runs", { user_id: w.ana, workflow_name: "example", status: "paused", gate_decision_id: w.cardId, node_statuses: [], created_at: w.now, updated_at: w.now });
      await ctx.db.patch(w.cardId, { workflow_run_id: id });
      return id;
    });
    await w.sweep();
    const [line] = await w.sent();
    expect(line.content).toContain('cast decide cancel sd-1 --note "<why this card no longer applies>"');
    const result = await w.t.mutation(api.sessionDecisions.withdraw, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-hold", reason: "The booking no longer applies" }) as any;
    expect(result.error).toBeUndefined();
    expect((await w.card()).status).toBe("withdrawn");
    expect(await w.t.run((ctx: any) => ctx.db.get(run))).toMatchObject({ status: "failed", fail_reason: "gate withdrawn" });
  });

  test("a message that never arrived (the asker's machine is off) passes the card on after its window", async () => {
    const w = await world({ until: past(), role: true });
    await w.sweep();
    await w.t.run(async (ctx: any) => { const c = await ctx.db.get(w.cardId); await ctx.db.patch(w.cardId, { until: { ...c.until, sent: { ...c.until.sent, at: Date.now() - 3 * HOUR } } }); });
    expect((await w.sweep()).passed).toEqual(["sd-1"]);
    expect((await w.card()).until.told.to).toBe("role");
    expect(await w.sent()).toHaveLength(1);
  });

  // Three hours on, with the message to the asker still in the queue.
  const overdue = async (row: Record<string, unknown> = {}) => {
    const w = await world({ until: past(), holder: true });
    await w.t.run((ctx: any) => ctx.db.patch(w.asker, { owner_device_id: "laptop" }));
    await w.sweep();
    await w.t.run(async (ctx: any) => {
      const c = await ctx.db.get(w.cardId);
      await ctx.db.patch(w.cardId, { until: { ...c.until, sent: { ...c.until.sent, at: Date.now() - 3 * HOUR } } });
      for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.patch(m._id, row);
    });
    const [first] = await w.sent();
    // The asker's machine comes back and asks for the message.
    const reconnect = () => w.t.mutation(api.pendingMessages.claimPendingMessageForDelivery, { api_token: TOKEN, message_id: first._id, conversation_id: first.conversation_id, device_id: "laptop", use: "paste" }) as Promise<any>;
    const live = async () => (await w.sent()).filter((m) => m.status !== "cancelled").map((m) => String(m.conversation_id));
    return { ...w, first, reconnect, live };
  };

  test.each([["waiting", {}], ["failed and tried again", { status: "failed" }], ["given up on", { status: "undeliverable" }]])("the card passes on only with the first message taken back (%s): a machine that comes back late gets nothing", async (_, row) => {
    const w = await overdue(row);
    await w.sweep();
    expect(await w.live()).toEqual([String(w.holder)]);
    expect(await w.reconnect()).toBeNull();
    await w.sweep();
    expect(await w.live()).toEqual([String(w.holder)]);
    expect((await w.card()).until.sent.to).toBe("holder");
  });

  test("a machine that came back first and has the message in hand keeps the card: nobody else hears", async () => {
    const w = await overdue();
    expect(await w.reconnect()).toMatchObject({ status: "pending" });
    await w.sweep();
    expect(await w.live()).toEqual([String(w.asker)]);
    await w.arrive();
    await w.sweep();
    expect(await w.live()).toEqual([String(w.asker)]);
    expect((await w.card()).until.told.to).toBe("asker");
  });

  test("a message typed in that nothing confirmed counts as heard", async () => {
    const w = await overdue({ status: "failed", delivery_disposition_reason: UNCONFIRMED_DELIVERY_REASON, paste_verified_at: Date.now() });
    await w.sweep();
    expect(await w.live()).toEqual([String(w.asker)]);
    expect((await w.card()).until.told.to).toBe("asker");
  });

  test("one folded into a turn with other messages stays with its session", async () => {
    const w = await overdue();
    const joint = await w.t.run(async (ctx: any) => {
      const { _id, _creationTime, client_id, ...rest } = await ctx.db.get(w.first._id);
      const id = await ctx.db.insert("pending_messages", { ...rest, content: "both" });
      await ctx.db.patch(_id, { status: "cancelled", merged_into: id });
      return id;
    });
    await w.sweep();
    expect(await w.live()).toEqual([]);
    expect((await w.t.run((ctx: any) => ctx.db.get(joint)) as any).status).toBe("pending");
    expect((await w.card()).until.sent.to).toBe("asker");
  });

  test("one a role's new seat took over is taken back there", async () => {
    const w = await overdue();
    await w.t.run(async (ctx: any) => {
      const { _id, _creationTime, ...seat } = await ctx.db.get(w.asker);
      const next = await ctx.db.insert("conversations", { ...seat, session_id: "s-ask2", short_id: "jx7ask2" });
      await ctx.db.patch(w.first._id, { conversation_id: next, moved_from_conversation_id: w.asker });
      await ctx.db.patch(w.asker, { inbox_killed_at: Date.now() });
    });
    await w.sweep();
    expect(await w.live()).toEqual([String(w.holder)]);
  });

  test("with nobody to pass it on to, the message keeps waiting for its session", async () => {
    const w = await overdue();
    await w.t.run((ctx: any) => ctx.db.patch(w.holder, { inbox_killed_at: Date.now() }));
    await w.sweep();
    expect(await w.live()).toEqual([String(w.asker)]);
    expect(await w.reconnect()).toMatchObject({ status: "pending" });
  });

  test("an asker that heard and then ended was told: nobody else is, and the card says so", async () => {
    const w = await world({ until: past(), holder: true, role: true });
    await w.sweep();
    await w.arrive();
    await w.t.run((ctx: any) => ctx.db.patch(w.asker, { inbox_killed_at: Date.now() }));
    await w.sweep();
    expect(await w.sent()).toHaveLength(1);
    expect((await w.card()).until.told.to).toBe("asker");
  });

  test("two sessions on the task: only the first one picked hears, whichever is active later", async () => {
    const w = await world({ until: past(), asker: DEAD, holder: true });
    await w.sweep();
    await w.arrive();
    await w.t.run(async (ctx: any) => {
      const { _id, _creationTime, ...first } = await ctx.db.get(w.holder);
      const second = await ctx.db.insert("conversations", { ...first, session_id: "s-hold2", short_id: "jx7hol2", updated_at: Date.now() + HOUR });
      const task = await ctx.db.get(w.task);
      await ctx.db.patch(w.task, { conversation_ids: [second, ...(task.conversation_ids ?? [])] });
    });
    await w.sweep();
    expect(await w.sent()).toHaveLength(1);
    expect((await w.card()).until.told.to).toBe("holder");
  });

  test("a send being tried again keeps its window; one whose session ended first passes on", async () => {
    const w = await world({ until: past(), role: true });
    await w.sweep();
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("pending_messages").collect()) await ctx.db.patch(m._id, { status: "failed" }); });
    expect((await w.sweep()).passed).toEqual(["sd-1"]);
    expect((await w.card()).until.told).toBeUndefined();
    await w.t.run((ctx: any) => ctx.db.patch(w.asker, { inbox_killed_at: Date.now() }));
    await w.sweep();
    expect((await w.card()).until.told.to).toBe("role");
  });

  test("no session left: the role that answers for the flow gets a task, once", async () => {
    const w = await world({ until: past(), asker: DEAD, role: true });
    await w.sweep();
    await w.sweep();
    const filed = (await w.all("tasks")).filter((x) => String(x.title).includes("has passed"));
    expect(filed).toHaveLength(1);
    expect(filed[0].description).toContain("Which room?");
    expect((await w.card()).until.told.to).toBe("role");
  });

  test.each([
    ["private", { is_private: true }],
    ["shared as a summary only", { team_visibility: "summary" }],
    ["temporary and expired", { temporary_expired_at: 1 }],
  ])("the role's task leaves the card's words out when its session is %s", async (_, session) => {
    const w = await world({ until: past(), asker: { ...DEAD, ...session }, role: true });
    await w.sweep();
    const [filed] = (await w.all("tasks")).filter((x) => String(x.title).includes("has passed"));
    expect(filed.description).toContain("sd-1");
    expect(filed.title).not.toContain("Which room?");
    expect(filed.title).not.toContain(then);
    expect(filed.description).not.toContain("Which room?");
    expect(filed.description).not.toContain(then);
  });

  test("nobody to tell: the card claims nothing and the next sweep tries again", async () => {
    const w = await world({ until: past(), asker: DEAD });
    expect((await w.sweep()).passed).toEqual([]);
    expect((await w.card()).until.told).toBeUndefined();
  });

  test("a card with no time, or one still ahead, tells nobody", async () => {
    const none = await world();
    const ahead = await world({ until: { at: Date.now() + HOUR, then } });
    for (const w of [none, ahead]) {
      expect((await w.sweep()).passed).toEqual([]);
      expect(await w.sent()).toHaveLength(0);
    }
  });
});

test("a card drawn from a reference carries its time", async () => {
  const until = { at: Date.now() + HOUR, then };
  const w = await world({ until });
  expect(answerBubbleShape(await w.card()).until).toEqual(until);
  expect(answerBubbleShape({ ...(await w.card()), until: undefined }).until).toBeNull();
});

test("a team may read a card only through its own session or its own task, and never a person's priority card", async () => {
  const w = await world();
  const said = (row: object = {}, session: object = {}, task: object = {}) => w.t.run(async (ctx: any) => {
    const other = await ctx.db.insert("teams", { name: "Birch", created_at: w.now, invite_code: "y" });
    await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: other, role: "admin", joined_at: w.now, visibility: "full" });
    const at = (o: any) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v === "OTHER" ? other : v === "team:OTHER" ? `team:${other}` : v]));
    const { _id: a, _creationTime: b, ...conv } = await ctx.db.get(w.asker);
    const { _id: c, _creationTime: d, ...work } = await ctx.db.get(w.task);
    const conversation_id = await ctx.db.insert("conversations", { ...conv, ...at(session) });
    const task_id = await ctx.db.insert("tasks", { ...work, ...at(task) });
    return await teamMayRead(ctx, { ...(await ctx.db.get(w.cardId)), conversation_id, task_id, ...at(row) } as any);
  });
  expect(await said()).toBe(true);
  expect(await said({}, { team_id: "OTHER" })).toBe(false);
  const hidden = { is_private: true };
  expect(await said({ workflow_run_id: "run" }, hidden)).toBe(true);
  expect(await said({}, hidden)).toBe(false);
  expect(await said({ workflow_run_id: "run" }, hidden, { workspace: "team:OTHER" })).toBe(false);
  expect(await said({ priority_card: { changes: [] } })).toBe(false);
  expect(await said({ team_id: undefined })).toBe(false);
});
