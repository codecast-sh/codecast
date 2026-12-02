import { describe, expect, test } from "bun:test";
import { DORMANT_CLAIM_TTL_MS } from "./agentStatus";
import { deriveLiveAt, inboxEpoch, type WorkingSetRow } from "./inboxProjection";
import { pinAsksPerson, placeProjectableRow } from "./inboxPlacement";

// ct-104809: a session whose agent's latest word asks the person to decide was
// filed as Sleeping ("nothing scheduled · back to you in 58m") because the
// agent had declared dormant with a wake the system cannot verify, and that
// bare claim is trusted for DORMANT_CLAIM_TTL_MS before anything looks at what
// the turn asked. The ask belongs under Needs You now, not in two hours.

const EPOCH = inboxEpoch(1_800_000_000_000);
const HOUR = 60 * 60 * 1000;

// The recorded parent session's own words (judge:replay-review, ct-104809).
const DECISION_ASK =
  "Decision needed: each round has found new P1s, all in the same area: who can see the change (guests, private channels, masking). I'd merge once a review has no P1s";

// A live daemon reporting the agent's declared `dormant`, quiet for an hour
// (inside the claim window), with no trigger, loop, open work, child or
// server-seen park behind it: the unverifiable claim the card drew as
// "nothing scheduled". The ask is a plain-text question, not a `cast decide`
// in this session (that one sat on its worker), so `asking` is false.
function placed(words: string, extra: Record<string, any> = {}): string {
  const quietSince = EPOCH - HOUR;
  const facts: WorkingSetRow & Record<string, any> = {
    _id: "parent",
    status: "active",
    title: "Littlebird gap monitoring",
    message_count: 120,
    updated_at: quietSince,
    agent_status: "dormant",
    agent_status_updated_at: quietSince,
    last_heartbeat: EPOCH - 5_000,
    daemon_alive_until: EPOCH + 60_000,
    last_turn_origin: "machine",
    last_turn_at: quietSince - 60_000,
    thread_state_status: "dormant",
    thread_state_at: quietSince,
    thread_state: words,
    idle_summary: words,
    ...extra,
  };
  return placeProjectableRow({ ...facts, ...deriveLiveAt(facts, EPOCH) } as any, false, EPOCH).bucket;
}

describe("placeProjectableRow — an unverified dormant claim whose latest word asks the person", () => {
  test("the claim window is the two hours the report saw", () => {
    expect(DORMANT_CLAIM_TTL_MS).toBe(2 * HOUR);
  });

  test("files under Needs You inside the claim window, not as Sleeping", () => {
    expect(placed(DECISION_ASK)).not.toBe("dormant");
    expect(["needs_input", "questions"]).toContain(placed(DECISION_ASK));
  });

  // Guard: a claim that names only a machine's next move keeps its window.
  test("a claim that names a machine wake and asks nothing still sleeps inside the window", () => {
    expect(placed("Waiting on CI for the sync fix\nNext: 3 PM re-check, then merge if green")).toBe("dormant");
  });

  test("a pin older than the latest turn is not the agent's word on it, so its ask parks nothing new", () => {
    const quietSince = EPOCH - HOUR;
    expect(placed(DECISION_ASK, { thread_state_at: quietSince - 10 * 60_000, last_turn_at: quietSince - 60_000 })).toBe("dormant");
  });
});

describe("pinAsksPerson", () => {
  test("a question, a You: line or a decision asks; a machine's next move does not", () => {
    expect(pinAsksPerson(DECISION_ASK)).toBe(true);
    expect(pinAsksPerson("Release waits on a signing key\nYou: add it to the repo secrets")).toBe(true);
    expect(pinAsksPerson("Merge once review is clean?")).toBe(true);
    expect(pinAsksPerson("BLOCKED: needs a prod grant")).toBe(true);
    expect(pinAsksPerson("Waiting on jx7abc's reply\nDone: draft pushed · tests green\nNext: merge when it answers")).toBe(false);
    expect(pinAsksPerson(null)).toBe(false);
  });
});
