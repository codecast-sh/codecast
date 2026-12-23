// The locks a write plants, released through the dispatch a window really runs
// (lib/hostedKick makeAppDispatch: the binding inside the app's wrapper, as
// useEnsureDispatch builds it). A wrapper that drops the engine's lock ids
// leaves an owners change, a priority drag and a decision's answer holding
// this window's paint over whatever the server answers (ct-116841).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { DispatchCallArgs } from "../../lib/dispatchBinding";
import { makeAppDispatch } from "../../lib/hostedKick";
import { applySessionOwnersRead } from "../../hooks/useSyncSessionOwners";
import { guardClientResolution } from "@codecast/convex/convex/sessionDecisions";
import { syncDecisionDetails } from "../../hooks/useSyncDecisionDetail";
import { DECISION_ANSWER_FIELDS } from "../ackSettledLocks";
import { useInboxStore } from "../inboxStore";

const ME = "u_me";
const BO = "u_bo";
const ASHOT = "u_ashot";
const S = "s".repeat(32);
const D = "d".repeat(32);
const NOW = Date.now();
const owner = {};
const st = () => useInboxStore.getState() as any;
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let n = 0; n < 8; n++) await tick(); };

type Call = DispatchCallArgs & { resolve: (v: unknown) => void };
let calls: Call[] = [];
const sent = (action: string) => calls.filter((c) => c.action === action);
// The server's envelope. `at`: the log position the write landed at; none when the server wrote nothing.
const answer = async (call: Call, at?: number) => {
  call.resolve({ __syncAckV1: at === undefined ? [] : [{ scope_key: `user:${ME}`, position: at }], __syncAckV2: [], result: null });
  await settle();
};

const priority = (n: number, person_pos: number) => ({
  _id: `p${n}`, short_id: `pri-${n}`, title: `P${n}`, status: "active", person_pos, ai_rank: null, last_active_at: 1,
  user_id: ME, workspace: "team:t1", mine: true, counts: { critical_done: 0, critical_total: 0 }, sessions: [],
});
const pushPriorities = (rows: unknown[]) => st().syncTable("priorities", rows);
const person = (id: string, added_at: number) => ({ user_id: id, name: id, email: null, added_by: ASHOT, added_at });
const pushOwners = (...ids: string[]) => applySessionOwnersRead(S, {
  session_owners: true, conversation_id: S, people: ids.map((id, i) => person(id, i + 1)), role: null, parent_session: null,
  implicit_starter: null, starter_id: ASHOT, role_started: false, can_edit: true, owners_changed_at: 1,
} as any);
const decision = (over: Record<string, unknown> = {}) => ({
  _id: D, short_id: "sd-9", conversation_id: "c1", session_id: "s1", question: "Which store?", user_id: ME,
  options: [{ label: "Postgres" }, { label: "SQLite" }, { label: "Redis" }], blocking: true, created_at: NOW - 60_000, status: "pending", ...over,
});
const pushDecision = (over: Record<string, unknown>) => st().syncTable("sessionDecisions", [decision(over)], { isDelta: true });

const locks = (prefix: string) => Object.entries(st().pending).filter(([k]) => k.startsWith(prefix)) as Array<[string, any]>;
const acked = (prefix: string) => locks(prefix).map(([, e]) => !!e.acked);

beforeEach(() => {
  calls = [];
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" }, pending: {}, sessionOwners: {}, priorities: {}, sessionDecisions: { [D]: decision() },
    sessions: { [S]: { _id: S, session_id: S, title: "Freeze case", user_id: ASHOT, owners_model: true, owned_by_me: false, implicit_owner: null, org_role_id: null, owner_session_id: null, updated_at: NOW, message_count: 3 } },
    addOptimisticMessage: () => "client-1", sendMessage: () => {},
  } as any);
  st()._setDispatch(makeAppDispatch((a) => new Promise((resolve) => { calls.push({ ...a, resolve }); }), async () => {}), { owner });
  pushOwners(ASHOT);
  pushPriorities([priority(1, 1), priority(2, 2), priority(3, 3)]);
});
afterEach(() => st()._clearDispatch(owner));

describe("each write releases its own locks once the server answers", () => {
  test("an owner change", async () => {
    st().applySessionOwners(S, { add: [ME] }, { remove: [ME] });
    await tick();
    // Another write's locks, still in flight, are not this answer's to release.
    st().movePriority("pri-3", 1);
    await tick();
    await answer(sent("applySessionOwners")[0]);
    expect(acked(`sessionOwners:${S}:`).every(Boolean)).toBe(true);
    expect(acked(`sessions:${S}:owned_by_me`)).toEqual([true]);
    expect(locks("priorities:").length).toBeGreaterThan(0);
    expect(acked("priorities:").some(Boolean)).toBe(false);
    // Bo was added at the same moment: the server's list lands, not the paint.
    pushOwners(ASHOT, ME, BO);
    expect(st().sessionOwners[S].people_ids).toEqual([ASHOT, ME, BO]);
    expect(locks(`sessionOwners:${S}:`)).toEqual([]);
  });

  test("a priority drag", async () => {
    st().movePriority("pri-3", 1);
    await tick();
    await answer(sent("movePriority")[0]);
    pushPriorities([priority(1, 20), priority(2, 30), priority(3, 10)]);
    expect(locks("priorities:")).toEqual([]);
    expect([1, 2, 3].map((n) => st().priorities[`p${n}`].person_pos)).toEqual([20, 30, 10]);
  });

  test("a decision answer", async () => {
    st().answerDecision(D, { index: 1 });
    await tick();
    await answer(sent("answerDecision")[0]);
    pushDecision({ status: "answered", answer_index: 1, resolved_at: 777 });
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
    expect(st().sessionDecisions[D].resolved_at).toBe(777);
  });
});

describe("a late answer the server dropped ends on the server's answer", () => {
  // An approval card is answered once; the first answer wins on the server.
  const server = { approval_card: true, status: "answered", answer_index: 0, resolved_at: NOW - 30_000, answered_by: { kind: "user", id: BO } };
  test("pushed after the acknowledgement", async () => {
    st().answerDecision(D, { index: 1 });
    await tick();
    await answer(sent("answerDecision")[0]);
    pushDecision(server);
    expect(st().sessionDecisions[D]).toMatchObject(server);
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
  });

  test("pushed before the acknowledgement, with nothing to push after it", async () => {
    st().answerDecision(D, { index: 1 });
    await tick();
    pushDecision(server);
    await answer(sent("answerDecision")[0]);
    expect(st().sessionDecisions[D]).toMatchObject(server);
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
  });

  test("dismissed elsewhere, pushed before the acknowledgement", async () => {
    st().answerDecision(D, { index: 1 });
    await tick();
    pushDecision({ status: "dismissed", resolved_at: 5 });
    await answer(sent("answerDecision")[0]);
    expect(st().sessionDecisions[D].status).toBe("dismissed");
    expect(st().sessionDecisions[D].answer_index).toBeUndefined();
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
  });

  // The server leaves an unset answer field out of the row, so each winner must clear what this window painted there.
  const late = {
    "a typed answer over a late pick": { mine: { index: 0 }, theirs: { status: "answered", answer_text: "wait for legal" } },
    "a pick over a late typed answer": { mine: { text: "please hold off" }, theirs: { status: "answered", answer_index: 0 } },
    "a form's answer over a late pick": { mine: { index: 0 }, theirs: { status: "answered", answer_json: { a: 1 } } },
    "a dismissal over a late pick": { mine: { index: 1 }, theirs: { status: "dismissed" } },
  } as const;
  for (const [name, { mine, theirs }] of Object.entries(late)) {
    const row = { approval_card: true, resolved_at: NOW - 30_000, answered_by: { kind: "user", id: BO }, ...theirs };
    const ends = () => {
      const { answer_index, answer_text, answer_json, status, resolved_at } = st().sessionDecisions[D];
      const t = theirs as Record<string, unknown>;
      expect({ answer_index, answer_text, answer_json, status, resolved_at }).toEqual({ answer_index: t.answer_index, answer_text: t.answer_text, answer_json: t.answer_json, status: theirs.status, resolved_at: NOW - 30_000 });
      expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
    };
    const press = async () => { st().answerDecision(D, mine); await tick(); };
    test(`${name}, pushed after the acknowledgement`, async () => {
      await press();
      await answer(sent("answerDecision")[0]);
      pushDecision(row);
      ends();
    });
    test(`${name}, pushed before the acknowledgement`, async () => {
      await press();
      pushDecision(row);
      await answer(sent("answerDecision")[0]);
      ends();
    });
    test(`${name}, brought by the decision's own page after the acknowledgement`, async () => {
      await press();
      await answer(sent("answerDecision")[0]);
      syncDecisionDetails([{ _id: D, decision: decision(row) } as any]);
      ends();
    });
  }

  test("a push from before the answer, still pending, leaves the painted answer's fields held", async () => {
    st().answerDecision(D, { text: "please hold off" });
    await tick();
    pushDecision({});
    expect(st().sessionDecisions[D]).toMatchObject({ status: "answered", answer_text: "please hold off" });
  });

  test("an answer the server takes as a change keeps its paint over the one it replaces, until its own echo", async () => {
    st().answerDecision(D, { index: 1 });
    await tick();
    // Bo answered an ordinary decision first; the server takes this answer as a change of it.
    pushDecision({ ...server, approval_card: undefined });
    await answer(sent("answerDecision")[0], 9);
    expect(st().sessionDecisions[D].answer_index).toBe(1);
    pushDecision({ status: "answered", answer_index: 1, resolved_at: 11, answered_by: { kind: "user", id: ME } });
    expect(st().sessionDecisions[D]).toMatchObject({ answer_index: 1, resolved_at: 11 });
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
  });
});

// The server's own rule decides each case (convex guardClientResolution), so the client's reading of it cannot drift:
// what the server drops ends on the row it holds, and what it takes keeps this window's paint until its echo.
describe("every answer against every row the server may hold ends as the server's rule says", () => {
  const kinds: Record<string, Record<string, unknown>> = {
    ordinary: {}, "approval card": { approval_card: true }, "gate on a run": { workflow_run_id: "run1" }, "command card": { run: { state: "done" } },
    "access card": { category: "access" }, "silent card": { silent: true },
  };
  const held: Record<string, Record<string, unknown>> = {
    "Bo's pick": { status: "answered", answer_index: 0, answered_by: { kind: "user", id: BO } },
    "Bo's words": { status: "answered", answer_text: "wait for legal", answered_by: { kind: "user", id: BO } },
    "a role's pick": { status: "answered", answer_index: 0, answered_by: { kind: "role", id: "r1" } },
    "Bo's dismissal": { status: "dismissed", answered_by: { kind: "user", id: BO } },
    "a withdrawal": { status: "withdrawn" },
  };
  const mine = { "a pick": { index: 1 }, words: { text: "please hold off" }, "a dismissal": { dismiss: true as const } };
  const facts = (r: any) => ({ status: r.status, answer_index: r.answer_index, answer_text: r.answer_text, resolved_at: r.resolved_at });
  for (const [kind, extra] of Object.entries(kinds)) for (const [on, record] of Object.entries(held)) for (const [press, mineAnswer] of Object.entries(mine)) {
    test(`${press} on ${kind}, over ${on}`, async () => {
      const server = decision({ ...extra, ...record, resolved_at: 5 });
      for (const pushFirst of [true, false]) {
        calls = [];
        useInboxStore.setState({ pending: {}, sessionDecisions: { [D]: decision(extra) } } as any);
        st().answerDecision(D, mineAnswer);
        await tick();
        const painted = facts(st().sessionDecisions[D]);
        const patch = sent("answerDecision")[0].patches.session_decisions[D];
        const dropped = Object.keys(guardClientResolution(server as any, patch, ME)).length === 0;
        if (pushFirst) pushDecision({ ...extra, ...record, resolved_at: 5 });
        await answer(sent("answerDecision")[0], dropped ? undefined : 9);
        if (!pushFirst && dropped) pushDecision({ ...extra, ...record, resolved_at: 5 });
        expect(facts(st().sessionDecisions[D])).toEqual(dropped ? facts(server) : painted);
        if (dropped) expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
      }
    });
  }
});

// The Ship button on a change card and Apply or Keep on a project's proposal answer the card on the same rail as the
// decision's own page, under their own action names: what settles is the answer the send planted.
describe("a decision answered by another action settles the same way", () => {
  const PROJECT = "j".repeat(32);
  const rails = {
    startShip: {
      options: ["Ship", "Revise", "Drop"].map((label) => ({ label })),
      press: () => st().startShip({ kind: "task", id: "t".repeat(32) }, "ship-1", D),
    },
    resolveExpectationProposal: {
      options: ["Apply it", "Keep the lines", "Rework it"].map((label) => ({ label })),
      press: () => st().resolveExpectationProposal(PROJECT, "xp-2", "apply"),
    },
  };
  for (const [action, { options, press }] of Object.entries(rails)) {
    const card = { options, approval_card: true };
    const bo = { ...card, status: "answered", answer_index: 1, answer_text: "after the demo", resolved_at: NOW - 30_000, answered_by: { kind: "user", id: BO } };
    const start = async () => {
      useInboxStore.setState({
        sessionDecisions: { [D]: decision(card) },
        projectExpectations: { [PROJECT]: { _id: PROJECT, current_version: 1, statements: [], proposals: [{ short_id: "xp-2", status: "open", summary: "", changes: 0, base_version: 1, created_at: 1, ops: [], card_id: D }] } },
      } as any);
      press();
      await tick();
      expect(st().sessionDecisions[D]).toMatchObject({ status: "answered", answer_index: 0 });
      expect(locks(`sessionDecisions:${D}:`).length).toBeGreaterThan(0);
      expect(sent(action)).toHaveLength(1);
    };
    const endsOnBo = () => {
      expect(st().sessionDecisions[D]).toMatchObject(bo);
      expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
    };
    test(`${action}, late, the answer on record pushed after the acknowledgement`, async () => {
      await start();
      await answer(sent(action)[0], 9);
      pushDecision(bo);
      endsOnBo();
    });
    test(`${action}, late, the answer on record pushed before the acknowledgement`, async () => {
      await start();
      pushDecision(bo);
      await answer(sent(action)[0], 9);
      endsOnBo();
    });
    test(`${action}, taken: the paint holds until its echo`, async () => {
      await start();
      await answer(sent(action)[0], 9);
      expect(st().sessionDecisions[D]).toMatchObject({ status: "answered", answer_index: 0 });
      pushDecision({ ...card, status: "answered", answer_index: 0, resolved_at: 777, answered_by: { kind: "user", id: ME } });
      expect(st().sessionDecisions[D]).toMatchObject({ answer_index: 0, resolved_at: 777 });
      expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
    });
  }

  // A reopen writes the same fields and answers nothing, so an answered row seen in flight is the one it reopens.
  const byRole = { status: "answered", answer_index: 0, resolved_at: 5, grant_id: "g1", answered_by: { kind: "role", id: "r1" } };
  test("reopening a role's answer stands over that answer pushed in flight, and the next answer lands", async () => {
    pushDecision(byRole);
    st().reopenDecision(D);
    await tick();
    pushDecision({ ...byRole, updated_at: 6 });
    await answer(sent("reopenDecision")[0], 9);
    expect(st().sessionDecisions[D].status).toBe("pending");
    expect(st().sessionDecisions[D].answer_index).toBeUndefined();
    pushDecision({ holder: { kind: "user", id: ME } });
    expect(st().sessionDecisions[D].status).toBe("pending");
    expect(st().sessionDecisions[D].answer_index).toBeUndefined();
    pushDecision({ status: "answered", answer_index: 2, resolved_at: 12, answered_by: { kind: "user", id: BO } });
    expect(st().sessionDecisions[D]).toMatchObject({ status: "answered", answer_index: 2, resolved_at: 12 });
    expect(DECISION_ANSWER_FIELDS.flatMap((f) => locks(`sessionDecisions:${D}:${f}`))).toEqual([]);
  });
});

describe("a newer local edit made while the first is in flight is not released early", () => {
  test("a second owner change", async () => {
    st().applySessionOwners(S, { add: [ME] }, { remove: [ME] });
    await tick();
    st().applySessionOwners(S, { add: [BO] }, { remove: [BO] });
    await tick();
    await answer(sent("applySessionOwners")[0]);
    // The server's answer to the first change knows nothing of Bo.
    pushOwners(ASHOT, ME);
    expect(st().sessionOwners[S].people_ids).toEqual([ASHOT, ME, BO]);
    await answer(sent("applySessionOwners")[1]);
    pushOwners(ASHOT, ME, BO);
    expect(locks(`sessionOwners:${S}:`)).toEqual([]);
  });

  test("a second drag, back to where the first began", async () => {
    st().movePriority("pri-3", 1);
    await tick();
    const first = st().priorities.p3.person_pos;
    st().movePriority("pri-3", 3);
    await tick();
    const second = st().priorities.p3.person_pos;
    expect(second).not.toBe(first);
    await answer(sent("movePriority")[0]);
    pushPriorities([priority(1, 1), priority(2, 2), priority(3, first)]);
    expect(st().priorities.p3.person_pos).toBe(second);
    await answer(sent("movePriority")[1]);
    pushPriorities([priority(1, 1), priority(2, 2), priority(3, 9)]);
    expect(st().priorities.p3.person_pos).toBe(9);
    expect(locks("priorities:")).toEqual([]);
  });

  test("a changed decision answer", async () => {
    pushDecision({ status: "answered", answer_index: 0, resolved_at: 1, answered_by: { kind: "user", id: ME } });
    st().answerDecision(D, { index: 1 });
    await tick();
    st().answerDecision(D, { index: 2 });
    await tick();
    await answer(sent("answerDecision")[0], 5);
    pushDecision({ status: "answered", answer_index: 1, resolved_at: 2, answered_by: { kind: "user", id: ME } });
    expect(st().sessionDecisions[D].answer_index).toBe(2);
    await answer(sent("answerDecision")[1], 6);
    pushDecision({ status: "answered", answer_index: 2, resolved_at: 3, answered_by: { kind: "user", id: ME } });
    expect(st().sessionDecisions[D]).toMatchObject({ answer_index: 2, resolved_at: 3 });
    expect(locks(`sessionDecisions:${D}:`)).toEqual([]);
  });
});
