// ct-106050: the Modern home board told a person whose sessions all exist but
// are closed (killed/stashed/snoozed) "No sessions yet", as plain text with no
// way to reach those sessions or start a new one. The body already receives the
// placed inbox, which carries the set-aside rows (dismissed, stashed, snoozed).
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { ModernFleetBody } from "../ModernFleetBoard";

const now = Date.now();
const closed = (id: string, over: Record<string, unknown> = {}) => ({
  _id: id, session_id: `s-${id}`, title: "Closed work", agent_type: "claude_code", message_count: 12,
  updated_at: now - 86_400_000, started_at: now - 2 * 86_400_000, inbox_killed_at: now - 3_600_000, ...over,
}) as any;

const emptyPlaced = (over: Record<string, unknown> = {}) => ({
  questions: [], pinned: [], needsInput: [], done: [], dormant: [], working: [], newSessions: [],
  stashed: [], snoozed: [], dismissed: [], placements: new Map(), ...over,
}) as any;

const render = (placed: any) => renderToStaticMarkup(
  <MemoryRouter>
    <ModernFleetBody placed={placed} opts={{ queued: new Set(), pendingSendIds: new Set(), now, stopped: () => null }} onOpen={() => {}} />
  </MemoryRouter>,
);

test("an account whose sessions are all closed is not told it has none", () => {
  const html = render(emptyPlaced({
    dismissed: [closed("jx7000000000000000000000000000cl1"), closed("jx7000000000000000000000000000cl2")],
    stashed: [closed("jx7000000000000000000000000000cl3", { inbox_killed_at: undefined, inbox_stashed_at: now - 3_600_000 })],
  }));
  expect(html).not.toMatch(/No sessions yet/i);
});

test("the empty board offers an action (reach closed sessions or start one), not plain text", () => {
  for (const placed of [
    emptyPlaced({ dismissed: [closed("jx7000000000000000000000000000cl1")] }),
    emptyPlaced(),
  ]) {
    const html = render(placed);
    expect(html).toMatch(/<(button|a)\b/);
  }
});
