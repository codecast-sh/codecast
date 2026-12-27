// A card's own time on the web: ahead, it says when in the reader's zone and what happens without an answer; passed, that
// it has, and the card stays open; settled, or with no sentence yet, nothing. A list repaints when only the time moves.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CardUntil, CardUntilFact } from "../CardUntil";
import { decisionRowSig } from "../../../hooks/useDecisionRows";
import { decisionQueueItems } from "../../../lib/decisionQueue";

const HOUR = 3_600_000;
const now = Date.now();
const then = "The booking lapses.";
const card = (until: object | null, status = "pending"): any => ({ _id: "d1", conversation_id: "c1", question: "Which room?", options: [{ label: "One" }], blocking: true, created_at: 1, status, until });
const text = (d: any) => renderToStaticMarkup(<CardUntil decision={d} />).replace(/<[^>]+>/g, "");

test("ahead: the time with its zone, and what happens without an answer", () => {
  const said = text(card({ at: now + 5 * HOUR, then }));
  expect(said).toMatch(/^Answer by \w{3}, \w{3} \d+, \d+:\d\d [AP]M \S+\. Without an answer: The booking lapses\.$/);
  expect(text(card({ at: now + 5 * HOUR, then, moved_from: now + 6 * HOUR }))).toContain("Moved from");
});

test("passed: still answerable, with the sentence, and the session only once it was told", () => {
  const late = card({ at: now - HOUR, then });
  expect(text(late)).toBe("This time has passed. You can still answer, but it may be too late for part of it. Without an answer: The booking lapses.");
  expect(text(card({ ...late.until, told: { to: "asker", at: now } }))).toContain("The session that asked has been told to update the card.");
});

test("a moved time shows even without the sentence, so nobody's window shrinks unseen", () => {
  expect(text(card({ at: now + HOUR, moved_from: now + 5 * HOUR }))).toMatch(/^Answer by .* Moved from /);
});

test("nothing without a time, without a sentence before it passes, or once settled", () => {
  for (const d of [card(null), card({ at: now + HOUR }), card({ at: now - HOUR, then }, "answered"), card({ at: now - HOUR, then }, "withdrawn")]) {
    expect(text(d)).toBe("");
    expect(renderToStaticMarkup(<CardUntilFact decision={d} />)).toBe("");
  }
});

test("a queue row carries the time from the card, and says it short", () => {
  const [item] = decisionQueueItems({ d1: card({ at: now + 5 * HOUR, then }) }, {});
  expect(renderToStaticMarkup(<CardUntilFact decision={item} />)).toContain("Answer in 5 h");
});

test("moving the time, or telling the session, repaints a list row", () => {
  const until = { at: now, then };
  const sigs = [card(null), card(until), card({ ...until, at: now + 1 }), card({ ...until, told: { to: "asker", at: now } })].map(decisionRowSig);
  expect(new Set(sigs).size).toBe(4);
});
