// Readers the sweep starts again count within the daily limit of the role whose session asked the card (cardRescue.ts), and
// the server reports one dry run of the sweep on its task.
import { afterEach, expect, setDefaultTimeout, setSystemTime, spyOn, test } from "bun:test";
import { RESTART_AFTER_MS } from "./cardRescue";
import { api, DEAD, HOUR, endWorlds, TOKEN, type Opts, world } from "./cardRescue.testkit";
import { everyMemberMayRead } from "./lib/decisionAccess";
import { PRIVATE_LOCK } from "./privacy";
import * as spawn from "./spawn";

setDefaultTimeout(60_000);
afterEach(endWorlds);

// ── A role's daily limit ─────────────────────────────────────────────────────

const NOON = Date.UTC(2026, 11, 14, 12);
const DAY = 24 * HOUR;

/** Cards with dead readers whose asker is a session @release started, with its daily `caps`; `used` hands are spent. */
async function limited(caps: Record<string, number>, opts: Opts & { used?: number; tokens?: number; role?: any; roleRow?: Record<string, unknown> } = {}) {
  setSystemTime(new Date(NOON));
  const w = await world({ ...opts, role: true, reader: DEAD });
  const hand = (day = "2026-12-14") => w.t.run((ctx: any) => ctx.db.insert("org_role_hands", { role_id: w.role, conversation_id: w.log, day }));
  const lead = await w.t.run(async (ctx: any) => {
    const standing = await ctx.db.insert("conversations", { user_id: w.ana, team_id: w.team, agent_type: "claude_code", session_id: "s-lead", short_id: "jx7lead", started_at: 1, updated_at: 1, message_count: 1, status: "active", standing_role_id: w.role } as any);
    const anchor = await ctx.db.insert("anchors", { host_user_id: w.ana, name: "Release Captain", scope_type: "team", team_id: w.team, conversation_id: standing, bot_user_id: w.ana, status: "active", created_at: 1, updated_at: 1 } as any);
    await ctx.db.patch(w.role, { anchor_id: anchor, trust: "direct", caps: { ...caps }, ...opts.roleRow } as any);
    await ctx.db.patch(w.ana, { timezone: "America/New_York" });
    for (const c of w.cards) await ctx.db.patch(c.asker, { org_role_id: w.role, role_started: true });
    if (opts.tokens) await ctx.db.insert("org_role_tokens", { role_id: w.role, conversation_id: w.log, day: "2026-12-14", tokens: opts.tokens });
    return standing;
  });
  for (let i = 0; i < (opts.used ?? 0); i++) await hand();
  const hands = async (day = "2026-12-14") => (await w.all("org_role_hands")).filter((h) => h.day === day).length;
  const move = (i: number) => w.t.mutation(api.cardRescue.move, { decision_id: w.cards[i].card });
  const notices = async (id: any) => (await w.sentTo(id)).filter((m) => m.includes("waits for its readers"));
  return { ...w, lead, hands, move, notices };
}

test("readers started again count within the daily limit of the asker's role, and are filed as its own start", async () => {
  const w = await limited({ hands_per_day: 5 }, { used: 3 });
  expect(await w.step()).toBe("start");
  expect(await w.hands()).toBe(5);
  for (const r of (await w.get(w.card)).readers) expect(await w.get(r.conversation_id)).toMatchObject({ org_role_id: w.role, org_role_hold: "filed", role_started: true, unattended: true });
});

test("with room for one of the two readers none starts and no try is used; after midnight UTC both start", async () => {
  const w = await limited({ hands_per_day: 5 }, { used: 4 });
  const seats = (await w.get(w.card)).readers;
  for (let n = 0; n < 5; n++) expect(await w.step()).toBe("limit");
  const card = await w.get(w.card);
  expect(card).toMatchObject({ status: "checking", readers: seats, read_limit_day: "2026-12-14", read_waits_until: Date.UTC(2026, 11, 15) });
  expect(card.read_rescue).toBeUndefined();
  expect(await w.hands()).toBe(4);
  setSystemTime(new Date(Date.UTC(2026, 11, 15, 0, 1)));
  expect(await w.step()).toBe("start");
  expect(await w.hands("2026-12-15")).toBe(2);
  expect(await w.get(w.card)).toMatchObject({ read_rescue: { starts: 1 }, read_waits_until: 0 });
});

test("a try already used stays as it was while the limit holds the next one", async () => {
  const at = NOON - 2 * HOUR;
  const w = await limited({ hands_per_day: 2 }, { used: 2, card: { read_rescue: { starts: 1, started_at: at } } });
  expect(await w.step()).toBe("limit");
  expect((await w.get(w.card)).read_rescue).toEqual({ starts: 1, started_at: at });
});

test("a role's daily token limit holds the readers too", async () => {
  const w = await limited({ tokens_per_day: 1000 }, { tokens: 1000 });
  expect(await w.step()).toBe("limit");
  expect(await w.hands()).toBe(0);
});

test("the asker and its lead are told once per card and day, across an edit, in their own time zone; nobody else is", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  await w.step();
  await w.step();
  await w.t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", question: "Ship the fee change?" });
  // The new version is not waiting for the limit until its own readers are due.
  expect(await w.get(w.card)).toMatchObject({ check_version: 3, read_limit_day: "2026-12-14", read_waits_until: 0 });
  setSystemTime(new Date(NOON + HOUR));
  expect(await w.step()).toBe("limit");
  expect((await w.get(w.card)).read_waits_until).toBe(Date.UTC(2026, 11, 15));
  for (const id of [w.asker, w.lead]) {
    const lines = await w.notices(id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("@release");
    expect(lines[0]).toContain("Dec 14, 2026 19:00 EST");
    // Its id is all it says of the card: neither its question nor its options.
    expect(lines[0]).toContain("Card sd-1 ");
    expect(lines[0]).not.toMatch(/Ship|fee change/);
  }
  expect(await w.all("notifications")).toHaveLength(0);
  expect(await w.all("decision_inbox")).toHaveLength(0);
  setSystemTime(new Date(NOON + DAY));
  await w.t.run((ctx: any) => ctx.db.insert("org_role_hands", { role_id: w.role, conversation_id: w.log, day: "2026-12-15" }));
  expect(await w.step()).toBe("limit");
  expect(await w.notices(w.asker)).toHaveLength(2);
});

test("the limit notice states the wait without instructing a direct contact", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  await w.step();
  for (const id of [w.asker, w.lead]) {
    const notice = (await w.notices(id))[0];
    expect(notice).toContain("waits for its readers");
    expect(notice).not.toContain("tell the person directly");
  }
});

test("a lead that asked the card itself is told once, and a killed asker not at all", async () => {
  const own = await limited({ hands_per_day: 2 }, { used: 2 });
  await own.patch(own.card, { conversation_id: own.lead });
  await own.step();
  expect(await own.notices(own.lead)).toHaveLength(1);
  const dead = await limited({ hands_per_day: 2 }, { used: 2, asker: DEAD });
  await dead.step();
  expect(await dead.notices(dead.asker)).toHaveLength(0);
  expect(await dead.notices(dead.lead)).toHaveLength(1);
});

test("two cards of one role in one pass never go over its limit together", async () => {
  const w = await limited({ hands_per_day: 3 }, { cards: 2 });
  // Both fit when each is looked at alone; the second is judged again once the first has started.
  expect([await w.move(0), await w.move(1)]).toEqual(["start", "limit"]);
  expect(await w.hands()).toBe(2);
  // A sweep plans the same, and holds when its moves run in the other order.
  const swept = await limited({ hands_per_day: 3 }, { cards: 2 });
  const { cards, starts } = await swept.pass();
  expect(cards.map((c) => [c.step, c.moved])).toEqual([["start", true], ["wait: daily limit of @release", true]]);
  expect(starts).toEqual({ "@release": 2 });
  expect([await swept.move(1), await swept.move(0)]).toEqual(["start", "limit"]);
  expect(await swept.hands()).toBe(2);
});

test("a dry sweep names the role whose limit holds a card and counts the starts of each role, and changes nothing", async () => {
  const w = await limited({ hands_per_day: 5 }, { cards: 3 });
  const dry = await w.pass(true);
  expect(dry.cards.map((c) => c.step)).toEqual(["start", "start", "wait: daily limit of @release"]);
  expect(dry.starts).toEqual({ "@release": 4 });
  expect(dry.cards.some((c) => c.moved)).toBe(false);
  expect((await w.get(w.cards[2].card)).read_waits_until).toBeUndefined();
});

test("a sweep takes the mark off a card that no longer waits for the limit, and picks a held one once", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  expect((await w.sweep())[0]).toMatchObject({ step: "wait: daily limit of @release", moved: true });
  await w.step();
  expect((await w.sweep())[0]).toMatchObject({ step: "wait: daily limit of @release", moved: false });
  await w.patch(w.readers[0].conversation_id, { inbox_killed_at: undefined, updated_at: NOON });
  await w.patch(w.readers[1].conversation_id, { inbox_killed_at: undefined, updated_at: NOON });
  expect((await w.sweep())[0].step).toBe("wait: being read");
  expect((await w.get(w.card)).read_waits_until).toBe(0);
});

test("an asker with no role starts readers outside every limit, and is counted under no role", async () => {
  const w = await limited({ hands_per_day: 1 }, { used: 1 });
  await w.patch(w.asker, { org_role_id: undefined, role_started: undefined });
  expect((await w.pass(true)).starts).toEqual({ "no role": 2 });
  expect(await w.step()).toBe("start");
  expect(await w.hands()).toBe(1);
  for (const r of (await w.get(w.card)).readers) expect((await w.get(r.conversation_id)).org_role_id).toBeUndefined();
});

test("a paused lead refuses the start: it uses a try, starts nobody, and sends no notice of a limit", async () => {
  const w = await limited({ hands_per_day: 5 }, { roleRow: { status: "paused" } });
  const dry = await w.pass(true);
  expect(dry.cards[0]).toMatchObject({ step: "start", refused: "Release Captain (@release) is paused: no new hands until a person resumes it" });
  expect(dry.starts).toEqual({});
  const seats = (await w.get(w.card)).readers;
  for (let n = 0; n < RESTART_AFTER_MS.length; n++) {
    await w.later(RESTART_AFTER_MS[n]).catch(() => {});
    expect(await w.step()).toBe("start");
  }
  expect(await w.get(w.card)).toMatchObject({ readers: seats, read_rescue: { starts: 3 } });
  expect(await w.hands()).toBe(0);
  expect([...await w.notices(w.asker), ...await w.notices(w.lead)]).toHaveLength(0);
  expect(await w.step()).toBe("show");
});

test("a daily limit below what a card needs is a refused start: it uses a try, with no notice and no waiting line", async () => {
  for (const cap of [1, 0]) {
    const w = await limited({ hands_per_day: cap });
    expect(await w.step()).toBe("start");
    const card = await w.get(w.card);
    expect(card.read_rescue.starts).toBe(1);
    expect(card.read_waits_until).toBeUndefined();
    expect(card.read_limit_day).toBeUndefined();
    expect(await w.hands()).toBe(0);
    expect([...await w.notices(w.asker), ...await w.notices(w.lead)]).toHaveLength(0);
  }
});

test("a card that needs one reader fits a daily limit of one", async () => {
  const w = await limited({ hands_per_day: 1 }, { checks: [["cold", "pass"]] });
  expect(await w.step()).toBe("start");
  expect(await w.hands()).toBe(1);
  // Used up, that same limit is one to wait for.
  const spent = await limited({ hands_per_day: 1 }, { used: 1, checks: [["cold", "pass"]] });
  expect(await spent.step()).toBe("limit");
});

test("a limit a person raises starts the readers on the next try that is due", async () => {
  const w = await limited({ hands_per_day: 1 });
  await w.step();
  await w.patch(w.role, { caps: { hands_per_day: 2 } });
  expect(await w.step()).toBe("wait");
  setSystemTime(new Date(NOON + RESTART_AFTER_MS[1]));
  expect(await w.step()).toBe("start");
  expect(await w.hands()).toBe(2);
  expect((await w.get(w.card)).read_rescue.starts).toBe(2);
});

test("a card waiting for the reset loses its waiting line when the limit is lowered below what it needs", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  expect(await w.step()).toBe("limit");
  expect((await w.get(w.card)).read_waits_until).toBe(Date.UTC(2026, 11, 15));
  await w.patch(w.role, { caps: { hands_per_day: 1 } });
  await w.sweep();
  expect((await w.get(w.card)).read_waits_until).toBe(0);
});

test("a limit is waited for only when no other limit rules the start out for good", async () => {
  // Used up and never enough: whichever limit is judged first, no reset helps.
  for (const w of [
    await limited({ hands_per_day: 2, tokens_per_day: 0 }, { used: 2 }),
    await limited({ hands_per_day: 1, tokens_per_day: 1000 }, { tokens: 1000 }),
    await limited({ tokens_per_day: 0 }),
  ]) {
    expect(await w.step()).toBe("start");
    const card = await w.get(w.card);
    expect(card.read_rescue.starts).toBe(1);
    expect(card.read_waits_until).toBeUndefined();
    expect([...await w.notices(w.asker), ...await w.notices(w.lead)]).toHaveLength(0);
  }
  // Both used up, both with room tomorrow.
  const both = await limited({ hands_per_day: 2, tokens_per_day: 1000 }, { used: 2, tokens: 1000 });
  expect(await both.step()).toBe("limit");
});

test("when the second start fails, the first new reader is seated and gives its verdict", async () => {
  const w = await limited({ hands_per_day: 9 });
  const real = spawn.spawnSessionCore;
  let n = 0;
  const spy = spyOn(spawn, "spawnSessionCore").mockImplementation(((...a: Parameters<typeof real>) => {
    if (++n === 2) throw new Error("no machine");
    return real(...a);
  }) as any);
  try {
    expect(await w.step()).toBe("start");
  } finally {
    spy.mockRestore();
  }
  expect(n).toBe(2);
  const [cold, record] = (await w.get(w.card)).readers;
  expect(String(cold.conversation_id)).not.toBe(String(w.readers[0].conversation_id));
  expect(String(record.conversation_id)).toBe(String(w.readers[1].conversation_id));
  expect(await w.verdict((await w.get(cold.conversation_id)).session_id, "pass")).toMatchObject({ recorded: "cold" });
});

test("a card picked as held just before midnight UTC starts no readers in that pass, and starts in the next", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  setSystemTime(new Date(Date.UTC(2026, 11, 14, 23, 59, 59)));
  expect((await w.sweep())[0]).toMatchObject({ step: "wait: daily limit of @release", moved: true });
  const due = async () => (await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("move")).map((f: any) => f.args[0]);
  const [picked] = await due();
  setSystemTime(new Date(Date.UTC(2026, 11, 15, 0, 0, 1)));
  expect(await w.t.mutation(api.cardRescue.move, picked)).toBe("wait");
  expect(await w.hands("2026-12-15")).toBe(0);
  expect((await w.get(w.card)).read_rescue).toBeUndefined();
  expect((await w.pass()).starts).toEqual({ "@release": 2 });
  expect(await w.t.mutation(api.cardRescue.move, (await due())[1])).toBe("start");
  expect(await w.hands("2026-12-15")).toBe(2);
});

test("naming new readers takes the waiting line off a card", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  await w.step();
  const res = await w.t.mutation(api.decisionReaders.registerReaders, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", version: 2, readers: [{ angle: "cold", session: "s-cold0" }, { angle: "record", session: "s-record0" }] });
  expect(res).toMatchObject({ readers: 2 });
  expect((await w.get(w.card)).read_waits_until).toBe(0);
});

test("a refusal that reaches the asker takes the waiting line off a card", async () => {
  const w = await limited({ hands_per_day: 2 }, { used: 2 });
  await w.step();
  await w.verdict("s-cold0", "pass");
  expect((await w.get(w.card)).read_waits_until).toBe(Date.UTC(2026, 11, 15));
  await w.verdict("s-record0", "revise");
  expect(await w.get(w.card)).toMatchObject({ status: "checking", read_rescue: { told: { to: "asker" } }, read_waits_until: 0 });
});

test("the spawn is told when the role starts the readers, so the account that asked is not made their owner", async () => {
  const w = await limited({ hands_per_day: 9 }, { cards: 2 });
  await w.patch(w.cards[1].asker, { org_role_id: undefined, role_started: undefined });
  const spy = spyOn(spawn, "spawnSessionCore");
  try {
    expect([await w.move(0), await w.move(1)]).toEqual(["start", "start"]);
    expect(spy.mock.calls.map((c) => !!c[2].roleStarted)).toEqual([true, true, false, false]);
  } finally {
    spy.mockRestore();
  }
});

// ── The one report of a dry run (reportOnce) ─────────────────────────────────

/** Ana's sessions shared with the team in full, as a team that reads each other's work has them. */
async function shared(w: any) {
  await w.t.run(async (ctx: any) => {
    for (const m of await ctx.db.query("team_memberships").collect()) await ctx.db.patch(m._id, { visibility: "full" });
    for (const c of w.cards) await ctx.db.patch(c.asker, { team_visibility: "full" });
  });
  return w;
}
const report = (w: any, task = "ct-9") => w.t.mutation(api.cardRescue.reportOnce, { task }) as Promise<string>;
const comments = async (w: any) => (await w.all("task_comments")).map((c: any) => String(c.text));
/** Every row but the comments and the two clocks a comment moves on its task, and what is scheduled. */
const everythingElse = async (w: any) => JSON.stringify([
  ...await Promise.all(["session_decisions", "conversations", "pending_messages", "org_role_hands", "org_roles", "notifications", "decision_inbox", "push_ring", "agent_tasks", "task_history"].map((t) => w.all(t))),
  (await w.all("tasks")).map(({ updated_at: _u, last_comment_at: _l, ...t }: any) => t),
  // Any comment sends the sync log on its way.
  (await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name !== "syncOutbox:drain"),
]);

test("the report is one comment over many runs, two at once included, and writes nothing else", async () => {
  const w = await shared(await limited({ hands_per_day: 3 }, { cards: 2 }));
  const before = await everythingElse(w);
  expect((await Promise.all([report(w), report(w)])).sort()).toEqual(["already", "posted"]);
  setSystemTime(new Date(NOON + DAY));
  for (let n = 0; n < 3; n++) expect(await report(w)).toBe("already");
  expect(await w.all("task_comments")).toMatchObject([{ task_id: w.task, author: "codecast", comment_type: "progress" }]);
  expect(await everythingElse(w)).toBe(before);
  // Someone quoting the report is not the report, whatever they are called.
  const quoted = await shared(await limited({ hands_per_day: 3 }));
  await quoted.t.run(async (ctx: any) => {
    for (const by of [{ author: "Ana" }, { author: "codecast", author_user_id: quoted.ana }])
      await ctx.db.insert("task_comments", { task_id: quoted.task, ...by, text: "Dry run of the stuck card sweep: when?", comment_type: "note", created_at: 1 } as any);
  });
  expect(await report(quoted)).toBe("posted");
});

test("the report lists what a pass at that moment does, with no word of a card, no name and no mention", async () => {
  const w = await shared(await limited({ hands_per_day: 3 }, { cards: 4 }));
  // The third is refused by a reader and goes back to its asker; the fourth is being read.
  await w.patch(w.cards[2].card, { checks: ["cold", "record"].map((angle, i) => ({ angle, verdict: "revise", findings: "The fee is wrong.", at: NOON, conversation_id: w.cards[2].readers[i].conversation_id })) });
  for (const r of w.cards[3].readers) await w.patch(r.conversation_id, { inbox_killed_at: undefined });
  await report(w);
  const [text] = await comments(w);
  expect(text).toBe([
    "Dry run of the stuck card sweep, 2026-12-14 12:00 UTC. Nothing was started, moved or sent.",
    "| Card | Step | Sessions | Role | In this pass |\n|---|---|---|---|---|\n| sd-1 | start | 2 | release | yes |\n| sd-2 | wait: daily limit of release | 0 | release | yes |\n| sd-3 | tell asker | 0 | none | yes |\n| sd-4 | wait: being read | 0 | none | no |",
    "Sessions this pass would start, per role: release 2.",
    "Other cards, not listed: 0 would move, 0 sessions would start.",
  ].join("\n\n"));
  expect(text).not.toMatch(/@|Ship|fee|Ana|Release Captain/);
  const listed = text.split("\n").filter((l: string) => l.startsWith("| sd-")).map((l: string) => l.split("|").slice(1, -1).map((x) => x.trim()));
  const did = await w.pass();
  expect(did.cards.map((c: any) => [c.card, c.step.replace("@", ""), String(c.sessions ?? 0), c.moved ? "yes" : "no"])).toEqual(listed.map((l: string[]) => [l[0], l[1], l[2], l[4]]));
  expect(did.starts).toEqual({ "@release": 2 });
  expect([await w.move(0), await w.move(1), await w.move(2), await w.move(3)]).toEqual(["start", "limit", "tell", "wait"]);
});

test("a private session's card, one shared as a summary and another team's are only in the report's totals, though routed to this team", async () => {
  const w = await shared(await limited({}, { cards: 4 }));
  await w.t.run(async (ctx: any) => {
    const other = await ctx.db.insert("teams", { name: "Other", created_at: 1, invite_code: "y" } as any);
    await ctx.db.patch(w.cards[0].asker, PRIVATE_LOCK);
    await ctx.db.patch(w.cards[1].asker, { team_visibility: "summary" });
    // Routed here by a stale stamp; its session is the other team's.
    await ctx.db.patch(w.cards[2].asker, { team_id: other });
  });
  await report(w);
  const [text] = await comments(w);
  expect(text.match(/sd-\d+/g)).toEqual(["sd-4"]);
  // The pass starts the two oldest, both unlisted; the listed one is due and has to wait for a later pass.
  expect(text).toContain("| sd-4 | start | 2 | release | no |");
  expect(text).toContain("Other cards, not listed: 2 would move, 4 sessions would start.");
});

test("a card is every member's when its session is shared in full, or the problem its run asks about is the team's", async () => {
  const w = await shared(await limited({}));
  const may = (asker: object, card: object = {}, task: object = {}) => w.t.run(async (ctx: any) => {
    const was = await ctx.db.get(w.asker);
    await ctx.db.patch(w.asker, asker);
    await ctx.db.patch(w.task, { workspace: `team:${w.team}`, ...task });
    const row = { ...(await ctx.db.get(w.card)), task_id: w.task, ...card };
    const read = await everyMemberMayRead(ctx, row, `team:${w.team}`);
    await ctx.db.replace(w.asker, was);
    return read;
  });
  const run = { workflow_run_id: "run" };
  expect(await may({})).toBe(true);
  expect(await may({ temporary_expired_at: 1 })).toBe(false);
  expect(await may(PRIVATE_LOCK)).toBe(false);
  expect(await may({}, { priority_card: { person: "Ana" } })).toBe(false);
  expect(await may(PRIVATE_LOCK, run)).toBe(true);
  expect(await may(PRIVATE_LOCK, run, { workspace: `user:${w.ana}` })).toBe(false);
  // A card about a code change is read by the change's readers alone, whoever may open the session or the task.
  const changeIn = (workspace: string) => w.t.run((ctx: any) => ctx.db.insert("code_changes", { workspace } as any));
  expect(await may({}, { ...run, change_id: await changeIn(`user:${w.ana}`) })).toBe(false);
  expect(await may(PRIVATE_LOCK, { change_id: await changeIn(`team:${w.team}`) })).toBe(true);
});

test("no report without its task: missing, a person's own, or one short id in two workspaces", async () => {
  const w = await shared(await limited({}));
  const { _id, _creationTime, ...task } = await w.get(w.task);
  expect(await report(w, "ct-404")).toBe("no task");
  for (const workspace of [`user:${w.ana}`, undefined]) {
    await w.patch(w.task, { workspace });
    expect(await report(w)).toBe("no task");
  }
  await w.patch(w.task, { workspace: task.workspace });
  await w.t.run((ctx: any) => ctx.db.insert("tasks", { ...task, team_id: undefined, workspace: `user:${w.ana}` }));
  expect(await report(w)).toBe("no task");
  expect(await comments(w)).toHaveLength(0);
});

test("the report is scheduled for its one task, and the sweep is not", async () => {
  const jobs = Object.values((await import("./crons")).default.crons) as any[];
  expect(jobs.filter((j) => String(j.name).includes("cardRescue:"))).toMatchObject([{ args: [{ task: "ct-117624" }] }]);
  expect(jobs.filter((j) => String(j.name).endsWith("cardRescue:reportOnce"))).toHaveLength(1);
});
