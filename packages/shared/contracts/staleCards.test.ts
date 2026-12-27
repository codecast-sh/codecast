import { describe, expect, test } from "bun:test";
import { classifyStaleCards, isApproval, isTypedWords, staleDays, type CardFacts } from "./staleCards";

const H = 3_600_000;
const T0 = new Date(2026, 11, 10, 9, 0, 0).getTime();
const card = (over: Partial<CardFacts> & Pick<CardFacts, "id">): CardFacts => ({
  short_id: over.id,
  status: "answered",
  question: "Land it?",
  created_at: T0,
  resolved_at: T0 + H,
  group: "ct-1",
  resolved_by_person: true,
  ...over,
});
const kinds = (cards: CardFacts[], now = T0 + 100 * H) => classifyStaleCards(cards, now).map((s) => `${s.id}:${s.kind}`).sort();

describe("classifyStaleCards", () => {
  test("a question asked again on the same task after the person approved it is re-asked", () => {
    const first = card({ id: "sd-1", answer_label: "Approve merge" });
    const again = card({ id: "sd-2", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H, answer_label: "Approve merge" });
    expect(kinds([first, again])).toEqual(["sd-2:reasked"]);
    expect(classifyStaleCards([first, again], T0)[0]).toMatchObject({ after: "sd-1", from: T0 + 2 * H, until: T0 + 3 * H });
  });

  test("an 'Asked again' card names the approval it repeats, even when the question changed", () => {
    const first = card({ id: "sd-1", group: "run-a", answer_label: "Ship" });
    const again = card({ id: "sd-2", group: "run-b", question: "Land it now?", created_at: T0 + 2 * H, status: "pending", resolved_at: undefined, context_md: '**Asked again.** Jason answered "Ship" on sd-1, and the run came back.' });
    expect(kinds([first, again])).toEqual(["sd-2:reasked"]);
  });

  test("a question asked again after a Revise, on another task, or before the answer is not re-asked", () => {
    const revised = card({ id: "sd-1", answer_label: "Revise" });
    const afterRevise = card({ id: "sd-2", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    const otherTask = card({ id: "sd-3", group: "ct-9", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    const approvedLater = card({ id: "sd-4", group: "ct-5", answer_label: "Approve", resolved_at: T0 + 5 * H });
    const askedBefore = card({ id: "sd-5", group: "ct-5", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    expect(kinds([revised, afterRevise, otherTask, approvedLater, askedBefore])).toEqual([]);
  });

  describe("a re-ask that names why it came back (ct-115264)", () => {
    const head = (on: string) => `**Asked again.** Jason Benn answered "Approve merge" on ${on} in an earlier run, and the run came back to this question. Since then:\n`;
    const broker = "- A person decides at the approval card: it changes what the broker is told (outreach/backend/prompts/agents/broker/facts/index.md,outreach/backend/prompts/agents/broker/facts/narrower-stops-standing.md,outreach/backend/prompts/agents/broker…";
    const approved = card({ id: "sd-1", answer_label: "Approve merge" });
    const again = (context_md: string, prev = approved) => kinds([prev, card({ id: "sd-2", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H, answer_label: "Ship", context_md })]);

    test("a finding from CI or a review is a new reason, so it is not stale (sd-7456)", () => {
      expect(again(`${head("sd-1")}- CI or a review found something: The reviewer asked for changes - high outreach/backend/src/lib/agent/wakeSender.ts:241-256 For a contact with an account rep…\n${broker}\n\n**What happened:** …`)).toEqual([]);
      expect(again(`${head("sd-1")}- The reviewer asked for changes, and no session made this change to fix them. The flag defaults on.`)).toEqual([]);
    });

    test("a rebase, a conflict, a wait in line or an empty finding is no new reason (sd-6704, sd-6874, sd-6623)", () => {
      expect(again(`${head("sd-1")}- The change does not rebase cleanly or fails the check on the default branch. {"rebased": false}\n- This change edits CI, so CI cannot vouch for it.`)).toEqual(["sd-2:reasked"]);
      expect(again(`${head("sd-1")}- still in line for the landing turn after 120 minutes; Merge asks again once the retest has read CI\n${broker}`)).toEqual(["sd-2:reasked"]);
      expect(again(`${head("sd-1")}- line: nopr-landing conflicts with origin/main in outreach/line/promptGuard.ts\n- CI or a review found something:\n${broker}`)).toEqual(["sd-2:reasked"]);
      expect(again(`${head("sd-1")}`)).toEqual(["sd-2:reasked"]);
    });

    test("a gated path is new only when the approved card named its gate without that path (sd-6694, sd-6868)", () => {
      // The approved card never mentioned a gate: the broker paths were the whole change all along.
      expect(again(`${head("sd-1")}${broker}`)).toEqual(["sd-2:reasked"]);
      // The approved card was itself asked at the same gate on the same paths.
      const sameGate = card({ id: "sd-1", answer_label: "Approve merge", context_md: `${head("sd-0")}${broker}` });
      expect(again(`${head("sd-1")}${broker}`, sameGate)).toEqual(["sd-2:reasked"]);
      // The fix since grew the change onto a gated path the approved card's gate did not name.
      expect(again(`${head("sd-1")}- A person decides at the approval card: it edits what judges changes (outreach/deploy.sh,outreach/backend/scripts/line.ts), so nothing it touches can vouch for it.`, sameGate)).toEqual([]);
    });
  });

  test("a dismissal well after the person's own words had answered it is settled elsewhere, from those words (sd-7325)", () => {
    const answered = card({ id: "sd-1", status: "dismissed", person_said_at: T0 + H / 2, resolved_at: T0 + H / 2 + 17 * 60_000 });
    expect(kinds([answered])).toEqual(["sd-1:dismissed_settled"]);
    expect(classifyStaleCards([answered], T0)[0]).toMatchObject({ from: T0 + H / 2, until: T0 + H / 2 + 17 * 60_000 });
  });

  test("a dismissal with no words of the person's, or in the same sitting as them, is declined and not stale (sd-6837, sd-6217, sd-7342)", () => {
    const misrouted = card({ id: "sd-1", status: "dismissed" });
    const repliedThenCleared = card({ id: "sd-2", status: "dismissed", person_said_at: T0 + H - 16_000, resolved_at: T0 + H });
    const byRole = card({ id: "sd-3", status: "dismissed", person_said_at: T0, resolved_at: T0 + 2 * H, resolved_by_person: false });
    expect(kinds([misrouted, repliedThenCleared, byRole])).toEqual([]);
  });
});

describe("isTypedWords", () => {
  test("a prompt a person typed counts; frames injected by sessions, the harness or a card's answer do not", () => {
    expect(isTypedWords("As kids, we used to have a corkboard atlas.")).toBe(true);
    expect(isTypedWords("<system-reminder>x</system-reminder>\nWhat card?")).toBe(true);
    expect(isTypedWords('<session-message from="jx7dvkq">\nYour card did not pass its readers.\n</session-message>')).toBe(false);
    expect(isTypedWords('<scheduled-task title="Worker ended its turn">…</scheduled-task>')).toBe(false);
    expect(isTypedWords('Decision: Keep it on the home server\n<cast-decision id="k97" question="Keep it there?"/>')).toBe(false);
    expect(isTypedWords("  ")).toBe(false);
  });

  test("a card left waiting on a done or dropped task is stale from the close, unless it closed with the task", () => {
    const now = T0 + 10 * H;
    const waiting = card({ id: "sd-1", status: "pending", resolved_at: undefined, task_closed_at: T0 + 2 * H });
    const answeredLate = card({ id: "sd-2", group: "ct-2", resolved_at: T0 + 5 * H, task_closed_at: T0 + 2 * H });
    const closedWithTask = card({ id: "sd-3", group: "ct-3", status: "withdrawn", resolved_at: T0 + 2 * H + 1000, task_closed_at: T0 + 2 * H });
    const answeredFirst = card({ id: "sd-4", group: "ct-4", resolved_at: T0 + H, task_closed_at: T0 + 2 * H });
    expect(kinds([waiting, answeredLate, closedWithTask, answeredFirst], now)).toEqual(["sd-1:pending_on_closed_task", "sd-2:pending_on_closed_task"]);
    expect(classifyStaleCards([waiting], now)[0]).toMatchObject({ from: T0 + 2 * H, until: now });
  });

  test("a card asked onto a task already done is stale from its ask: the work it asks about is finished", () => {
    const now = T0 + 10 * H;
    const askedAfter = card({ id: "sd-1", status: "pending", resolved_at: undefined, created_at: T0 + 3 * H, task_closed_at: T0 + 2 * H });
    expect(classifyStaleCards([askedAfter], now)).toEqual([{ id: "sd-1", short_id: "sd-1", kind: "pending_on_closed_task", from: T0 + 3 * H, until: now }]);
  });

  test("a waiting card every queue hides is stale now", () => {
    const now = T0 + 10 * H;
    const hidden = card({ id: "sd-1", status: "pending", resolved_at: undefined, hidden_now: true });
    expect(classifyStaleCards([hidden], now)).toEqual([{ id: "sd-1", short_id: "sd-1", kind: "hidden_waiting", from: now, until: now }]);
  });

  test("a card is stale from the time it gave for an answer until it closes, or until now", () => {
    const now = T0 + 10 * H;
    const waiting = card({ id: "sd-1", status: "pending", resolved_at: undefined, until_at: T0 + 3 * H });
    const closed = card({ id: "sd-2", question: "Another one?", resolved_at: T0 + 5 * H, until_at: T0 + 3 * H });
    const inTime = card({ id: "sd-3", question: "A third?", resolved_at: T0 + 2 * H, until_at: T0 + 3 * H });
    const ahead = card({ id: "sd-4", question: "A fourth?", status: "pending", resolved_at: undefined, until_at: now + H });
    expect(classifyStaleCards([waiting, closed, inTime, ahead], now).map((s) => [s.id, s.kind, s.from, s.until])).toEqual([["sd-1", "time_passed", T0 + 3 * H, now], ["sd-2", "time_passed", T0 + 3 * H, T0 + 5 * H]]);
  });

  test("a card that never reached a queue is never stale", () => {
    const first = card({ id: "sd-1", answer_label: "Approve" });
    const checking = card({ id: "sd-2", status: "checking", created_at: T0 + 2 * H, resolved_at: undefined, task_closed_at: T0, hidden_now: true });
    expect(kinds([first, checking])).toEqual([]);
  });
});

test("isApproval reads the words that let work go ahead", () => {
  expect(["Approve merge", "Ship", "Yes", "Fund it", "lgtm"].map(isApproval)).toEqual([true, true, true, false, true]);
  expect(isApproval(undefined)).toBe(false);
});

describe("staleDays", () => {
  test("a kind this cast does not know, from a newer server, is left out", () => {
    expect(staleDays([{ id: "sd-1", kind: "someday" as any, from: T0, until: T0 }], T0, T0).map((d) => d.total)).toEqual([0]);
  });

  test("a card counts on every local day it was stale, once per day across kinds", () => {
    const since = T0 - 24 * H;
    const now = T0 + 48 * H;
    const days = staleDays([
      { id: "a", short_id: "sd-1", kind: "reasked", from: T0, until: T0 + 26 * H },
      { id: "a", short_id: "sd-1", kind: "pending_on_closed_task", from: T0 + H, until: T0 + 2 * H },
      { id: "b", short_id: "sd-2", kind: "hidden_waiting", from: now, until: now },
    ], since, now);
    expect(days.map((d) => [d.day, d.total])).toEqual([["2026-12-09", 0], ["2026-12-10", 1], ["2026-12-11", 1], ["2026-12-12", 1]]);
    expect(days[1].kinds).toEqual({ reasked: ["sd-1"], dismissed_settled: [], pending_on_closed_task: ["sd-1"], time_passed: [], hidden_waiting: [] });
    expect(days[3].kinds.hidden_waiting).toEqual(["sd-2"]);
  });

  test("a span that began before the window counts only inside it", () => {
    const days = staleDays([{ id: "a", kind: "reasked", from: T0 - 72 * H, until: T0 }], T0 - 24 * H, T0 + H);
    expect(days.map((d) => d.total)).toEqual([1, 1]);
  });
});
