import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import schema from "./schema";
import { makeFakeDb, schemaIndexes } from "./testDb";
import { _resetChildAuqProbeCacheForTests, buildAskingParents, computeInboxSessions, computeSessionsLiveness, sessionMapsFromManagedRows } from "./conversations";
import { CHILD_AUQ_PROBE_BUDGET, LIVE_POOL_HYDRATE_BUDGET, sampledReadSizes } from "./lib/livePoolBudget";
import { managedRowsOf } from "./lib/liveSessions";
import { INBOX_WINDOW_CAPS, shouldShowInInbox } from "../../shared/contracts/inboxProjection";
import { AGENT_IDLE_GRACE_MS } from "../../shared/contracts/agentStatus";

// ct-73243: listInboxSessions timed out on heavy accounts ("Function execution
// timed out (maximum duration: 3s)" and "Your request timed out performing too
// many system operations"). Each capped window is fine alone, but with every
// window full about 1,200 candidate rows go through computeInboxSessions and
// each pays its own enrichment reads, so the reads grow with rows x reads per
// row. Convex caps a query at 4,096 db calls; both the web's live subscription
// and the CLI's call must stay at half that on an account where every window
// is full, without dropping rows silently (whatever is left out is named in
// `truncated`).

const ME = "users_me";
const OTHER = "users_other";
const MIN = 60 * 1000;
const READ_BUDGET = 2048;
const CHILDREN_PER_ROW = 3;
// Pending blocking `cast decide` questions asked of the viewer: each costs the
// CLI about one read. A busy owners-model account (the flag-on case) runs at
// twice the default.
const PENDING_DECISIONS = 50;
const BUSY_PENDING_DECISIONS = 100;

type Window = keyof typeof INBOX_WINDOW_CAPS;
// The nested and escalated windows exist only under the owners model (the flag-on case below).
const WINDOWS = (Object.keys(INBOX_WINDOW_CAPS) as Window[]).filter((w) => w !== "nested" && w !== "escalated");
const MODEL_WINDOWS = Object.keys(INBOX_WINDOW_CAPS) as Window[];
const TEAM = "teams_union";

// The web live subscription's call: include_liveness:false,
// fast_fields_in_overlay:true, split:true.
const WEB = { includeLiveness: false, fastFieldsInOverlay: true, splitHot: true };
// inboxForCLI's call: liveness on (the default) and the projection stamped.
const CLI = { includeLiveness: true, projection: true };

// One db call is one get or one query execution (collect, take, first,
// unique, a page or an iterator step). Convex counts its limits the same way.
// Calls are also counted per queried table, so a test can pin one read path.
function countingDb(db: any) {
  let calls = 0;
  const byTable = new Map<string, number>();
  const getsById = new Map<string, number>();
  const docsByTable = new Map<string, number>();
  const wrap = (q: any, table: string | null): any => new Proxy(q, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== "function") return value;
      return (...args: any[]) => {
        const out = value.apply(target, args);
        const t = prop === "query" ? String(args[0]) : table;
        if (prop === "get" && table === null) getsById.set(String(args[0]), (getsById.get(String(args[0])) ?? 0) + 1);
        if (out && typeof out.then === "function") {
          return out.then((v: any) => {
            calls++;
            if (t) byTable.set(t, (byTable.get(t) ?? 0) + 1);
            if (t) docsByTable.set(t, (docsByTable.get(t) ?? 0) + (Array.isArray(v) ? v.length : v ? 1 : 0));
            return v;
          });
        }
        return out && typeof out === "object" ? wrap(out, t) : out;
      };
    },
  });
  return {
    db: wrap(db, null),
    calls: () => calls,
    queriesOf: (table: string) => byTable.get(table) ?? 0,
    docsOf: (table: string) => docsByTable.get(table) ?? 0,
    gets: () => new Set(getsById.keys()),
    // Ids one execution got more than once: each duplicate is a read a shared memo saves.
    regets: () => [...getsById].filter(([, n]) => n > 1).map(([id]) => id),
  };
}

// An account with `perWindow(w)` rows in every window. Every top-level row
// carries what a busy account's rows carry: a plan and a task from a shared
// pool, a session_owners row (owner_user_id cached the way
// syncPrimaryOwnerCache writes it), a managed_sessions row, and, unless it is
// parked (dismissed or stashed), CHILDREN_PER_ROW subagent children. The
// newest PENDING_DECISIONS rows each hold a pending blocking `cast decide`.
// `windowOf` names the window that admits each top-level row.
function account(perWindow: (w: Window) => number, world: { model?: boolean; decisions?: number } = {}) {
  const pendingDecisions = world.decisions ?? PENDING_DECISIONS;
  const now = Date.now();
  const conversations: any[] = [];
  const session_owners: any[] = [];
  const managed_sessions: any[] = [];
  const plans: any[] = [];
  const tasks: any[] = [];
  const session_decisions: any[] = [];
  const decision_inbox: any[] = [];
  const windowOf = new Map<string, Window>();
  const users: any[] = [
    { _id: ME, name: "Me", email: "me@example.com" },
    { _id: OTHER, name: "Bot", email: "bot@example.com" },
  ];
  for (let k = 0; k < 20; k++) {
    plans.push({ _id: `plans_${k}`, user_id: OTHER, workspace: `team:${TEAM}`, short_id: `pl-${k}`, title: `Plan ${k}`, status: "active" });
    tasks.push({ _id: `tasks_${k}`, user_id: OTHER, workspace: `team:${TEAM}`, short_id: `ct-${k}`, title: `Task ${k}`, status: "in_progress" });
  }
  let n = 0;
  const conv = (window: Window | null, extra: any, opts: { parked?: boolean; owner?: { user: string; by: string; seen: boolean } } = {}) => {
    n++;
    const id = `conversations_${n}`;
    const runner = extra.user_id ?? ME;
    const owner = opts.owner ?? { user: ME, by: ME, seen: true };
    const row = {
      ...(world.model ? { team_id: TEAM } : {}),
      _id: id, user_id: runner, status: "active", is_subagent: false, session_id: `s${n}`,
      started_at: now - 60 * MIN - n, updated_at: now - n * 1000,
      message_count: 10, last_message_role: "assistant", title: `Session ${n}`,
      active_plan_id: `plans_${n % 20}`, active_task_id: `tasks_${n % 20}`,
      owner_user_id: owner.user,
      ...extra,
    };
    conversations.push(row);
    if (window) windowOf.set(id, window);
    session_owners.push({
      _id: `session_owners_${n}`, conversation_id: id, user_id: owner.user, added_by: owner.by,
      added_at: now - n * MIN, ...(owner.seen ? { seen_at: now - n * MIN } : {}),
    });
    managed_sessions.push({
      _id: `managed_sessions_${n}`, session_id: `s${n}`, conversation_id: id, user_id: runner, pid: 1000 + n,
      started_at: now - 60 * MIN, last_heartbeat: now - (n % 5) * 1000,
      agent_status: n % 3 === 0 ? "working" : "idle", agent_status_updated_at: now - n * 1000,
    });
    if (!opts.parked) {
      for (let c = 0; c < CHILDREN_PER_ROW; c++) {
        conversations.push({
          ...(world.model ? { team_id: TEAM } : {}),
          _id: `${id}_sub${c}`, user_id: runner, status: "active", is_subagent: true,
          parent_conversation_id: id, session_id: `s${n}_sub${c}`, started_at: now - n - c, updated_at: now - n * 1000 - c,
          message_count: 3, last_message_role: "assistant",
        });
      }
    }
    if (session_decisions.length < pendingDecisions && !extra.is_subagent) {
      const d = session_decisions.length;
      session_decisions.push({
        _id: `session_decisions_${d}`, conversation_id: id, session_id: `s${n}`, user_id: runner,
        question: `Decision ${d}?`, options: [{ label: "yes" }, { label: "no" }],
        status: "pending", blocking: true, asked_user_ids: [ME],
      });
      decision_inbox.push({ _id: `decision_inbox_${d}`, decision_id: `session_decisions_${d}`, user_id: ME, status: "pending", created_at: now - d * MIN });
    }
    return row;
  };
  for (let i = 0; i < perWindow("recent"); i++) conv("recent", {});
  for (let i = 0; i < perWindow("pinned"); i++) conv("pinned", { inbox_pinned_at: now - i * MIN });
  for (let i = 0; i < perWindow("dismissed"); i++) conv("dismissed", { inbox_dismissed_at: now - i * MIN }, { parked: true });
  for (let i = 0; i < perWindow("stashed"); i++) conv("stashed", { inbox_stashed_at: now - i * MIN }, { parked: true });
  for (let i = 0; i < perWindow("snoozed"); i++) conv("snoozed", { inbox_snoozed_until: now + (i + 1) * 60 * MIN });
  // An adopted child stands as a top-level row; its parent was dismissed long
  // ago, outside every window.
  for (let i = 0; i < perWindow("adopted"); i++) {
    const parent = conv(null, { inbox_dismissed_at: now - 40 * 24 * 60 * MIN }, { parked: true });
    conv("adopted", { is_subagent: true, parent_conversation_id: parent._id, inbox_adopted_at: now - i * MIN });
  }
  // Sessions run by another account and assigned to me, half not yet seen.
  for (let i = 0; i < perWindow("owned"); i++) {
    conv("owned", { user_id: OTHER, acting_user_id: OTHER }, { owner: { user: ME, by: OTHER, seen: i % 2 === 0 } });
  }
  // Under the owners model: subagents released from their parent, mine through
  // the implicit starter with no owner row, which only the nested window reads.
  if (world.model) {
    for (let i = 0; i < perWindow("nested"); i++) {
      n++;
      conversations.push({
        team_id: TEAM, _id: `conversations_${n}`, user_id: ME, status: "active", is_subagent: true, session_id: `s${n}`,
        parent_conversation_id: "conversations_1", parent_released_at: now - 1000, started_at: now - 60 * MIN - n, updated_at: now - n * 1000,
        message_count: 4, last_message_role: "assistant", title: `Released ${n}`,
      });
      windowOf.set(`conversations_${n}`, "nested");
    }
    // Waits that escalated to me on a role's runs an agent account runs: no
    // owner row, not mine to run, seated by the escalated window alone.
    for (let i = 0; i < perWindow("escalated"); i++) {
      n++;
      conversations.push({
        team_id: TEAM, _id: `conversations_${n}`, user_id: OTHER, status: "active", is_subagent: false, session_id: `s${n}`,
        org_role_id: "org_roles_r", role_started: true, wait_up_at: now - i * MIN, wait_up_count: 6, wait_up_person: ME,
        // Shared with the team in full, so the person it reached can open it.
        is_private: false,
        started_at: now - 60 * MIN - n, updated_at: now - n * 1000, message_count: 6, last_message_role: "assistant", title: `Escalated ${n}`,
      });
      windowOf.set(`conversations_${n}`, "escalated");
    }
  }
  // The owner window reads my newest owner rows first: make the assigned ones
  // the newest, so the window fills with exactly the rows it exists for.
  for (const r of session_owners) if (r.added_by === OTHER) r.added_at += 1e9;
  return {
    data: {
      users, conversations, session_owners, managed_sessions, plans, tasks, session_decisions, decision_inbox, messages: [],
      ...(world.model ? {
        teams: [{ _id: TEAM, name: "Union", features: { session_owners: true } }],
        team_memberships: [ME, OTHER].map((u, i) => ({ _id: `team_memberships_${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1, visibility: "full" })),
      } : {}),
    },
    windowOf,
  };
}

const full = () => account((w) => INBOX_WINDOW_CAPS[w] + 1);
const fullModel = () => account((w) => INBOX_WINDOW_CAPS[w] + 1, { model: true, decisions: BUSY_PENDING_DECISIONS });
const light = () => account(() => 20);

async function run(fixture: ReturnType<typeof account>, opts: any) {
  _resetChildAuqProbeCacheForTests();
  const { db, calls, queriesOf, docsOf, regets } = countingDb(makeFakeDb(fixture.data, { indexes: schemaIndexes(schema as any) }));
  const result = await computeInboxSessions({ db } as any, ME as any, opts);
  return { result, calls: calls(), queriesOf, docsOf, regets: regets() };
}

// Every row a window would admit that the result leaves out must name its
// window in `truncated`, and a window may leave out no more than what lies
// past its cap. show_all so the fold does not hide rows from the comparison
// (it counts what it hides in hidden_count either way).
function expectNoSilentDrop(fixture: ReturnType<typeof account>, result: { sessions: any[]; truncated: string[] }) {
  const returned = new Set(result.sessions.map((r) => r._id.toString()));
  const missingByWindow = new Map<Window, number>();
  const rowsByWindow = new Map<Window, number>();
  for (const c of fixture.data.conversations) {
    const w = fixture.windowOf.get(c._id);
    if (!w || !shouldShowInInbox(c)) continue;
    rowsByWindow.set(w, (rowsByWindow.get(w) ?? 0) + 1);
    if (returned.has(c._id)) continue;
    expect({ id: c._id, window: w, named: result.truncated.includes(w) }).toEqual({ id: c._id, window: w, named: true });
    missingByWindow.set(w, (missingByWindow.get(w) ?? 0) + 1);
  }
  for (const w of WINDOWS) {
    expect({ window: w, missing: missingByWindow.get(w) ?? 0 }).toEqual({
      window: w,
      missing: Math.min(missingByWindow.get(w) ?? 0, Math.max(0, (rowsByWindow.get(w) ?? 0) - INBOX_WINDOW_CAPS[w])),
    });
  }
}

beforeEach(() => _resetChildAuqProbeCacheForTests());

describe("listInboxSessions read budget on a full account", () => {
  test("the web live subscription stays inside half of Convex's 4,096 db-call limit", async () => {
    const fixture = full();
    const { result, calls } = await run(fixture, WEB);
    console.log(`web listInboxSessions on a full account: ${calls} db calls, ${result.sessions.length} rows, truncated=${JSON.stringify(result.truncated)}`);
    for (const w of WINDOWS) expect(result.truncated).toContain(w as any);
    expect(calls).toBeLessThanOrEqual(READ_BUDGET);
  });

  test("the CLI's call (include_liveness:true, the projection) stays inside the same budget", async () => {
    const fixture = full();
    const { result, calls } = await run(fixture, CLI);
    console.log(`cli listInboxSessions on a full account: ${calls} db calls, ${result.sessions.length} rows, truncated=${JSON.stringify(result.truncated)}`);
    for (const w of WINDOWS) expect(result.truncated).toContain(w as any);
    expect(calls).toBeLessThanOrEqual(READ_BUDGET);
  });

  // Under the owners model every row reads its owners (the starter's user
  // doc, a released or dead parent), and the model's nested and escalated
  // windows join the scan, on a busy account's pending decisions: the same
  // budget holds, and each window lists its cap of members.
  test("flag on: the owners model's reads and windows stay inside the same budget, every window named", async () => {
    for (const opts of [WEB, CLI]) {
      const fixture = fullModel();
      const { result, calls, queriesOf, regets } = await run(fixture, opts);
      console.log(`owners-model listInboxSessions on a full account: ${calls} db calls, ${result.sessions.length} rows, truncated=${JSON.stringify(result.truncated)}`);
      for (const w of MODEL_WINDOWS) expect(result.truncated).toContain(w as any);
      expect(result.sessions.every((r: any) => r.owners_model === true)).toBe(true);
      const listed = new Set(result.sessions.map((r: any) => String(r._id)));
      const listedIn = (w: Window) => [...fixture.windowOf].filter(([id, win]) => win === w && listed.has(id)).length;
      expect(listedIn("nested")).toBe(INBOX_WINDOW_CAPS.nested);
      // 201 standing escalations seeded: 200 listed, the window named in truncated.
      expect([...fixture.windowOf.values()].filter((win) => win === "escalated").length).toBe(201);
      expect(listedIn("escalated")).toBe(200);
      // Team membership is read once per team, not once per escalated row
      // (every escalation here lives in one team and runs on one account):
      // the viewer's teams for the flag, then the window's access check, the
      // viewer's membership and the runner's, then the namer's proof that the
      // viewer and the author share a team: the viewer's teams and the author's,
      // once for the whole request (never once per row).
      expect(queriesOf("team_memberships")).toBe(5);
      // One execution reads a conversation once: the enrichment shares the
      // owners read's memo (inboxMemoGet), so a parent the owners rule read
      // for its child is not read again.
      expect(regets.filter((id: string) => id.startsWith("conversations_"))).toEqual([]);
      expect(calls).toBeLessThanOrEqual(READ_BUDGET);
    }
  });

  // A heartbeat rewrites a machine's `devices` row about every 45 seconds and a person's `users` row about as often. The
  // live list leaves liveness to the overlay so that no beat re-runs it, and naming the account a session runs under
  // must not bring the read back.
  test("the live list reads no device row, whatever account its sessions run under", async () => {
    for (const cc_account of [undefined, "work", "pool-me", "pool-mia", "pool-teammate", "pool-gone"]) {
      const fixture = light();
      const owned = fixture.data.conversations.filter((c: any) => c.user_id === ME);
      for (const c of owned) Object.assign(c, { cc_account, owner_device_id: "mac" });
      Object.assign(fixture.data, {
        users: [...fixture.data.users, { _id: "users_mia", email: "mia@example.com", hide_email: true }],
        team_memberships: [ME, "users_mia"].map((u, i) => ({ _id: `team_memberships_${i}`, user_id: u, team_id: TEAM, role: "member", joined_at: 1, visibility: "full" })),
        account_shares: [["me", ME], ["mia", "users_mia"]].map(([n, user_id]) => ({ _id: `account_shares_${n}`, user_id, team_id: TEAM, provider: "claude", email: `${n}@example.com`, shared_at: 1 })),
        devices: [{ _id: "devices_1", user_id: ME, device_id: "mac", last_seen: Date.now(), cc_accounts: { profiles: [{ name: "pool-teammate", email: "mia@example.com", pool_share_id: "account_shares_mia" }] } }],
        device_account_names: [{ _id: "device_account_names_1", user_id: ME, device_id: "mac", profiles: [{ name: "pool-me", email: "me@example.com", pool_share_id: "account_shares_me" }, { name: "pool-teammate", email: "mia@example.com", pool_share_id: "account_shares_mia" }] }],
      });
      const { result, queriesOf } = await run(fixture, WEB);
      const pooled = !!cc_account?.startsWith("pool-");
      expect({ cc_account, devices: queriesOf("devices"), names: queriesOf("device_account_names") }).toEqual({ cc_account, devices: 0, names: pooled ? 1 : 0 });
      const shown = new Set(result.sessions.filter((r: any) => r.user_id === ME).map((r: any) => r.cc_account));
      expect(shown.size).toBe(1);
      const [label] = [...shown];
      if (!pooled) expect(label).toBe(cc_account ?? null);
      else if (cc_account === "pool-me") expect(label).toBe("pool-me");
      else if (cc_account === "pool-gone") expect(label).toBe("pool-removed");
      else expect(label).toMatch(/^pool-teammate-[a-z0-9]{6}$/);
    }
  });

  test("no row a window admits goes missing without its window in truncated, and the rows match the pre-change code", async () => {
    const fixture = full();
    expectNoSilentDrop(fixture, (await run(fixture, { ...WEB, show_all: true })).result);
    expectNoSilentDrop(fixture, (await run(fixture, { ...CLI, show_all: true })).result);
    // The same rows the pre-change code (798caddd8) returns on this account.
    expect(snapshot(fixture, (await run(fixture, WEB)).result)).toEqual(FULL_BEFORE.web);
    expect(snapshot(fixture, (await run(fixture, CLI)).result)).toEqual(FULL_BEFORE.cli);
  });

  // An account that has owned 1,500 sessions reads the owner rows its candidates need, not all 1,500 on every run: that
  // range was the longest read of the live list and its overlay (2026-12-31).
  test("a long ownership history costs a read per owned candidate, and each still knows its owner", async () => {
    const fixture = account(() => 5);
    const now = Date.now();
    const old = (i: number) => now - 400 * 24 * 60 * MIN - i;
    const row = (id: string, user_id: string, added_at: number) => ({ _id: `session_owners_${id}`, conversation_id: `conversations_${id}`, user_id, added_by: ME, added_at, seen_at: added_at });
    for (let i = 0; i < 1500; i++) fixture.data.session_owners.push(row(`past_${i}`, ME, now + 1e10 - i));
    // Listed rows whose owner row is older than the window: 20 mine, 20 handed to another person.
    for (let i = 0; i < 40; i++) {
      const owner = i < 20 ? ME : OTHER;
      fixture.data.conversations.push({
        _id: `conversations_late_${i}`, user_id: ME, status: "active", is_subagent: false, session_id: `late_${i}`, owner_user_id: owner,
        started_at: now - 60 * MIN, updated_at: now - i, message_count: 3, last_message_role: "assistant", title: `Late ${i}`,
      });
      fixture.data.session_owners.push(row(`late_${i}`, owner, old(i)));
    }
    for (const opts of [WEB, CLI]) {
      const { result, docsOf } = await run(fixture, { ...opts, show_all: true });
      const late = result.sessions.filter((r: any) => String(r._id).startsWith("conversations_late_"));
      expect(late.map((r: any) => Number(String(r._id).split("_").pop())).sort((a: number, b: number) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i));
      expect(late.every((r: any) => r.owned_by_me === true)).toBe(true);
      expect(docsOf("session_owners")).toBeLessThan(500);
    }
  });

  test("a light account (20 per window) returns every row, the same as before the change", async () => {
    const fixture = light();
    const web = (await run(fixture, WEB)).result;
    const cli = (await run(fixture, CLI)).result;
    expectNoSilentDrop(fixture, (await run(fixture, { ...WEB, show_all: true })).result);
    // Recorded from the pre-change code (798caddd8) on this fixture: the
    // returned ids (sorted, hashed), hidden_count and truncated.
    expect(snapshot(fixture, web)).toEqual(LIGHT_BEFORE.web);
    expect(snapshot(fixture, cli)).toEqual(LIGHT_BEFORE.cli);
  });
});

// The one difference from that code: a child another account runs and shares
// with nobody stays off my list (lib/ownedChildRows listingRule). Those are
// checked to be absent, and counted back in for the comparison.
function snapshot(fixture: ReturnType<typeof account>, result: { sessions: any[]; hidden_count: number; truncated: string[] }) {
  const returned = new Set(result.sessions.map((r) => r._id.toString()));
  const unshared = fixture.data.conversations.filter((c) => c.user_id === OTHER && c.is_subagent && returned.has(c.parent_conversation_id)).map((c) => c._id);
  expect(unshared.length).toBeGreaterThan(0);
  expect(unshared.filter((id) => returned.has(id))).toEqual([]);
  const ids = [...returned, ...unshared].sort();
  return { rows: ids.length, ids: Bun.hash(ids.join(",")).toString(16), hidden_count: result.hidden_count, truncated: result.truncated };
}

const LIGHT_BEFORE = {
  web: { rows: 460, ids: "ab30a457f6d70891", hidden_count: 0, truncated: [] },
  cli: { rows: 460, ids: "ab30a457f6d70891", hidden_count: 0, truncated: [] },
};

const ALL_WINDOWS_CUT = ["recent", "pinned", "dismissed", "snoozed", "stashed", "owned", "adopted"];
const FULL_BEFORE = {
  web: { rows: 3360, ids: "bbfe461714e73718", hidden_count: 0, truncated: ALL_WINDOWS_CUT },
  cli: { rows: 3360, ids: "bbfe461714e73718", hidden_count: 0, truncated: ALL_WINDOWS_CUT },
};

// 2026-12-19: an account whose daemons beat about 2,000 sessions, nearly all
// of them workers that never surface in its inbox, made sessionsLiveness read
// one conversation per live session and one message per working child, and
// every web overlay subscription on it failed with "Too many reads" from
// 14:00 UTC. The pool and the probes are capped and the cut is named.
describe("sessionsLiveness read budget with thousands of live hidden sessions", () => {
  test("stays inside Convex's 4,096 db-call limit and names the capped pool and probes", async () => {
    const fixture = full();
    const now = Date.now();
    const parents = fixture.data.conversations.filter((c: any) => fixture.windowOf.get(c._id) === "recent").slice(0, 200);
    for (let i = 0; i < 2000; i++) {
      const id = `conversations_live_${i}`;
      fixture.data.conversations.push({
        _id: id, user_id: ME, status: "active", is_subagent: true, parent_conversation_id: parents[i % parents.length]._id,
        session_id: `live_${i}`, started_at: now - 30 * MIN, updated_at: now - i * 100, message_count: 5, last_message_role: "assistant",
      });
      fixture.data.managed_sessions.push({
        _id: `managed_sessions_live_${i}`, session_id: `live_${i}`, conversation_id: id, user_id: ME, pid: 50000 + i,
        started_at: now - 30 * MIN, last_heartbeat: now - 1000, agent_status: "working", agent_status_updated_at: now - i * 100,
      });
    }
    _resetChildAuqProbeCacheForTests();
    const { db, calls } = countingDb(makeFakeDb(fixture.data, { indexes: schemaIndexes(schema as any) }));
    const { projection } = await computeSessionsLiveness({ db } as any, ME as any);
    console.log(`sessionsLiveness with 2,000 live hidden sessions: ${calls()} db calls, truncated=${JSON.stringify(projection.truncated)}`);
    expect(projection.truncated).toContain("live_pool");
    expect(projection.truncated).toContain("child_probe");
    expect(calls()).toBeLessThan(4096);
    expect(LIVE_POOL_HYDRATE_BUDGET + CHILD_AUQ_PROBE_BUDGET).toBeLessThan(1024);

    // The CLI's call cuts the same probes, and names the cut the same way.
    _resetChildAuqProbeCacheForTests();
    const cli = countingDb(makeFakeDb(fixture.data, { indexes: schemaIndexes(schema as any) }));
    const listed = await computeInboxSessions({ db: cli.db } as any, ME as any, CLI);
    console.log(`cli listInboxSessions with 2,000 live hidden sessions: ${cli.calls()} db calls, truncated=${JSON.stringify(listed.truncated)}`);
    expect(listed.truncated).toContain("child_probe");
    expect(cli.calls()).toBeLessThan(4096);
  });
});

describe("sessionsLiveness reads that need nothing from each other", () => {
  // Each read is a wait on the database. In line, an account with 4,800 parked sessions waited 8 s a run (2026-12-31).
  test("the inbox windows, the managed rows and both decision reads start before any of them answers", async () => {
    const world = account(() => 2);
    const waitingFor = new Set(["conversations", "managed_sessions", "decision_inbox", "session_decisions"]);
    let open!: (together: boolean) => void;
    const allAsked = new Promise<boolean>((resolve) => { open = resolve; });
    const timer = setTimeout(() => open(false), 1000);
    const gate = (q: any): any => new Proxy(q, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        return (...args: any[]) => {
          if (prop === "query" && waitingFor.delete(String(args[0])) && waitingFor.size === 0) open(true);
          const out = value.apply(target, args);
          if (out && typeof out.then === "function") return allAsked.then(() => out);
          return out && typeof out === "object" ? gate(out) : out;
        };
      },
    });
    const { liveness } = await computeSessionsLiveness({ db: gate(makeFakeDb(world.data, { indexes: schemaIndexes(schema as any) })) }, ME as any);
    clearTimeout(timer);
    expect(await allAsked).toBe(true);
    expect(Object.keys(liveness).length).toBeGreaterThan(0);
  });
});

describe("buildAskingParents spends its probe budget on parents not yet asking", () => {
  test("a probe queued before a sibling's permission prompt lifted its parent takes no slot", async () => {
    const now = Date.now();
    const child = (id: string, pid: string, at: number) => ({ _id: id, parent_conversation_id: pid, updated_at: at, message_count: 4, status: "active" });
    const childrenByParent = new Map<string, any[]>([["A", [child("a1", "A", now), child("a2", "A", now - 1)]]]);
    for (let k = 0; k < CHILD_AUQ_PROBE_BUDGET; k++) childrenByParent.set(`B${k}`, [child(`b${k}`, `B${k}`, now - 10 - k)]);
    const ids = [...childrenByParent.values()].flat().map((c) => c._id);
    const maps = {
      ...sessionMapsFromManagedRows([], now),
      liveConvIds: new Set(ids),
      agentStatusMap: new Map<string, any>(ids.map((id) => [id, id === "a2" ? "permission_blocked" : "working"])),
      openTasksMap: new Map(),
      lastHeartbeatMap: new Map(ids.map((id) => [id, now])),
    };
    const read: string[] = [];
    const db = { query: () => ({ withIndex: (_: string, f: any) => { let conv = ""; f({ eq: (_k: string, v: string) => { conv = v; } }); return { order: () => ({ first: async () => { read.push(conv); return null; } }) }; } }) };
    _resetChildAuqProbeCacheForTests();
    const truncated = new Set<any>();
    const { asking } = await buildAskingParents({ db }, childrenByParent, maps as any, now, undefined, undefined, truncated);
    expect(asking.has("A")).toBe(true);
    expect(read).not.toContain("a1");
    expect(read.length).toBe(CHILD_AUQ_PROBE_BUDGET);
    expect(truncated.has("child_probe")).toBe(false);
  });
});

// A child whose own row cannot ask (a settled verdict, a stopped agent past its
// grace) never spends a probe: before, every non-idle status was probed, and on
// a busy account most of those were finished workers.
describe("buildAskingParents probes only children that could be asking", () => {
  test("settled and stopped children read nothing; a working child with an open poll lifts its parent", async () => {
    const now = Date.now();
    const old = now - 3 * 60 * MIN;
    const child = (id: string, pid: string) => ({ _id: id, parent_conversation_id: pid, updated_at: old, message_count: 4, status: "active", last_message_role: "assistant" });
    const settled: Array<[string, string]> = [["done", "done"], ["dormant", "dormant"], ["waiting", "waiting"], ["stopped", "stopped"]];
    const childrenByParent = new Map<string, any[]>();
    for (const [id] of settled) childrenByParent.set(`P_${id}`, [child(id, `P_${id}`)]);
    childrenByParent.set("P_live", [{ ...child("live", "P_live"), updated_at: now }]);
    const maps = {
      ...sessionMapsFromManagedRows([], now),
      liveConvIds: new Set(["live"]),
      agentStatusMap: new Map<string, any>([...settled, ["live", "working"]]),
      agentStatusUpdatedAtMap: new Map<string, number>([...settled.map(([id]) => [id, old] as [string, number]), ["live", now]]),
      lastHeartbeatMap: new Map([["live", now]]),
    };
    const read: string[] = [];
    const db = { query: () => ({ withIndex: (_: string, f: any) => { let conv = ""; f({ eq: (_k: string, v: string) => { conv = v; } }); return { order: () => ({ first: async () => { read.push(conv); return { role: "assistant", tool_calls: [{ name: "AskUserQuestion" }] }; } }) }; } }) };
    _resetChildAuqProbeCacheForTests();
    const { asking } = await buildAskingParents({ db }, childrenByParent, maps as any, now);
    expect(read).toEqual(["live"]);
    expect([...asking]).toEqual(["P_live"]);
  });

  test("a parent's lift ends at its child's status grace when the status changed before the last message synced", async () => {
    const now = Date.now();
    const statusAt = now - 40_000;
    const child = { _id: "c", parent_conversation_id: "P", updated_at: now - 36_000, message_count: 4, status: "active", last_message_role: "assistant" };
    const maps = {
      ...sessionMapsFromManagedRows([], now),
      liveConvIds: new Set(["c"]),
      agentStatusMap: new Map<string, any>([["c", "done"]]),
      agentStatusUpdatedAtMap: new Map<string, number>([["c", statusAt]]),
      lastHeartbeatMap: new Map([["c", now]]),
    };
    const db = { query: () => ({ withIndex: () => ({ order: () => ({ first: async () => ({ role: "assistant", tool_calls: [{ name: "AskUserQuestion" }] }) }) }) }) };
    _resetChildAuqProbeCacheForTests();
    const { asking, liftUntil } = await buildAskingParents({ db }, new Map([["P", [child]]]), maps as any, now);
    expect([...asking]).toEqual(["P"]);
    expect(liftUntil("P")).toBe(statusAt + AGENT_IDLE_GRACE_MS);
  });
});

describe("what the liveness overlay reads once", () => {
  test("the live pool takes the rows the scan already read, and newer decisions of the viewer's own runs are not read whole", async () => {
    const fixture = light();
    const now = Date.now();
    // Live workers the subagent window returns, and cards their queue rows carry (asked of someone else).
    const workers = fixture.data.conversations.filter((c: any) => c.is_subagent && c.user_id === ME && !c.inbox_adopted_at).slice(0, 50);
    workers.forEach((c: any, i: number) => {
      fixture.data.managed_sessions.push({ _id: `managed_sessions_w${i}`, session_id: c.session_id, conversation_id: c._id, user_id: ME, pid: i, started_at: now, last_heartbeat: now, agent_status: "idle", agent_status_updated_at: now });
      fixture.data.session_decisions.push({ _id: `session_decisions_w${i}`, conversation_id: c._id, session_id: c.session_id, user_id: ME, question: "?", options: [], status: "pending", blocking: true, asked_user_ids: [OTHER] });
    });
    // One card from before asked_user_ids still lifts its session.
    fixture.data.session_decisions.push({ _id: "session_decisions_old", conversation_id: "conversations_1", session_id: "s1", user_id: ME, question: "?", options: [], status: "pending", blocking: true });
    const { db, regets, docsOf, gets } = countingDb(makeFakeDb(fixture.data, { indexes: schemaIndexes(schema as any) }));
    const { liveness } = await computeSessionsLiveness({ db } as any, ME as any);
    expect(liveness.conversations_1.asking).toBe(true);
    expect(docsOf("session_decisions")).toBe(1);
    expect(workers.length).toBe(50);
    expect(regets()).toEqual([]);
    expect(workers.filter((c: any) => gets().has(c._id))).toEqual([]);
  });
});

describe("a user's heartbeat rows", () => {
  test("ranges by age return each row once, in the order one range gives them", async () => {
    const DAY = 86_400_000;
    const now = Date.UTC(2027, 0, 1, 15);
    const today = Date.UTC(2027, 0, 1);
    // On each edge, either side of it, far past the oldest, and after `now`.
    const times = [35, 20, 12, 7, 4, 3, 2.5, 2, 1.5, 1, 0.5, 0, -0.5].flatMap((d) => [today - d * DAY - 0.5, today - d * DAY, today - d * DAY + 0.5]).concat(today - 400 * DAY, now, now + 5_000);
    const managed_sessions = times.reverse().flatMap((t, i) => [ME, OTHER].map((user_id) => ({ _id: `managed_sessions_${i}_${user_id}`, _creationTime: t, user_id })));
    const db = makeFakeDb({ managed_sessions }, { indexes: schemaIndexes(schema as any) });
    const one = await db.query("managed_sessions").withIndex("by_user_id", (q: any) => q.eq("user_id", ME)).collect();
    expect(one.length).toBe(times.length);
    expect(await managedRowsOf({ db } as any, ME as any, now)).toEqual(one);
  });
});

describe("the sampled read sizes", () => {
  test("a sampled run answers the same as a plain one and logs sizes, never a value", async () => {
    const fixture = light();
    const db = makeFakeDb(fixture.data, { indexes: schemaIndexes(schema as any) });
    const logged: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: string) => { logged.push(line); });
    try {
      const plain = await computeInboxSessions({ db } as any, ME as any, WEB);
      const sizes = sampledReadSizes({ db } as any, "listInboxSessions", true, 0);
      const sampled = await computeInboxSessions(sizes.ctx as any, ME as any, WEB);
      sizes.log();
      expect(sampled.sessions).toEqual(plain.sessions);
    } finally { log.mockRestore(); }
    const marks = logged.filter((l) => l.startsWith("readMark ")).map((l) => JSON.parse(l.replace("readMark ", "")));
    const every40th = marks.map(([, , answered]) => answered).filter((n) => n % 40 === 0);
    expect(every40th).toEqual(every40th.map((_, i) => (i + 1) * 40));
    expect(every40th.length).toBeGreaterThan(0);
    for (const [, , answered, , rows] of marks) expect(answered % 40 === 0 || rows >= 100).toBe(true);
    for (const [, started, answered, name] of marks) { expect(started).toBeGreaterThanOrEqual(answered); expect(name).toMatch(/^[a-z_]+\.[a-z_]+$/); }
    expect(logged.length).toBe(marks.length + 1);
    const sizesLine = logged[logged.length - 1];
    const { reads, conversation_fields_kb } = JSON.parse(sizesLine.replace("readSizes ", ""));
    const recent = reads.find(([k]: [string]) => k === "conversations.by_user_plain_updated");
    expect(recent[1]).toBeGreaterThan(0);
    expect(conversation_fields_kb.map(([k]: [string]) => k)).toContain("title");
    expect(logged.join("\n")).not.toContain("Session 1");
  });
});
