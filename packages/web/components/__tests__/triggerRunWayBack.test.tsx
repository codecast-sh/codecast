// ct-104221: a run opened from a trigger's page lands in an ordinary
// conversation. The strip above it is the trigger's presence there, and while
// it rests collapsed (how a run opens) it must still carry a visible way back
// to that trigger's own page — not only inside the detail a chip click opens.
import { describe, expect, mock, test } from "bun:test";

const NOW = Date.now();
const RUN_CONV = "run-conv-13";
const trigger = {
  _id: "trA", short_id: "tr-77", title: "Sentry triage iOS Android", prompt: "Triage new Sentry issues",
  status: "scheduled", schedule_type: "recurring", interval_ms: 86_400_000, run_at: NOW + 3_600_000,
  run_count: 13, created_at: NOW - 30 * 86_400_000, mode: "apply",
  last_run_conversation_id: RUN_CONV, last_run_at: NOW - 6 * 86_400_000,
};
const realTriggers = { ...(await import("../../hooks/useSyncTriggers")) };
mock.module("../../hooks/useSyncTriggers", () => ({ ...realTriggers, useTriggers: () => ({ tasks: [trigger], ready: true }) }));

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { TriggerContextPanel } = await import("../TriggerContextPanel");

describe("a trigger's run keeps its way back to the trigger", () => {
  test("the collapsed strip on a run's conversation links to the trigger's page", () => {
    const html = renderToStaticMarkup(
      <ConvexProvider client={offlineConvexClient()}>
        <MemoryRouter initialEntries={[`/inbox?s=${RUN_CONV}`]}>
          <TriggerContextPanel conversationId={RUN_CONV} />
        </MemoryRouter>
      </ConvexProvider>,
    );
    // The strip rendered, as a run of this trigger, collapsed.
    expect(html).toContain("Sentry triage iOS Android");
    expect(html).toContain('aria-expanded="false"');
    // The way back: a link to /triggers/tr-77 without expanding anything.
    expect(html).toMatch(/<a [^>]*href="\/triggers\/(tr-77|trA)"/);
  });
});
