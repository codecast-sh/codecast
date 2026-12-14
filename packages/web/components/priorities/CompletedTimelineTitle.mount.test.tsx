// The Completed timeline's title (components/priorities/CompletedTimeline
// Entry) goes where the same title goes on an open row (PriorityBlock
// PriorityTitleLink): a priority its own session runs opens that session,
// any other opens the priority's page (ct-111067). Mounted in jsdom over the
// list's fixtures, beside an active row with a session so both ends of the
// same control are read on one page.
// Run: cd packages/web && bun test --isolate components/priorities/CompletedTimelineTitle.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { DAY, HISTORY, NOW, block, mount, row, sess, task } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");

const ACTIVE = fixtureId("actses");
const FINISHED = fixtureId("finses");
/** pri-1: active, its session runs it; pri-2: finished, its session ran it; pri-3: finished, no session. */
const ROWS = [
  row(1, "Deploys as one system", 1, [sess("actses", "Deploys as one system", "dormant", 1)], { session_run: true, session_id: ACTIVE }),
  row(2, "Codecast Priorities", null, [sess("finses", "Codecast Priorities", "idle", 30)], {
    session_run: true, session_id: FINISHED, status: "done", done_at: NOW - DAY,
  }),
  row(3, "An old finished thing", null, [task("ct-301", "Done long ago", "done", "high")], { status: "done", done_at: NOW - 2 * DAY }),
];

const entryTitle = (el: HTMLElement, id: string) =>
  el.querySelector(`[data-timeline-entry="${id}"] [data-priority-title]`) as HTMLAnchorElement | null;

test("a finished priority's title in Completed opens its session, as an active row's title does", async () => {
  const page = await mount(<PrioritiesView rows={ROWS as any} history={HISTORY as any} layout="wide" />);
  try {
    // The active row: its title opens its session.
    expect(block(page.container, "pri-1").querySelector("[data-priority-title]")!.getAttribute("href")).toBe(`/conversation/${ACTIVE}`);
    const finished = entryTitle(page.container, "pri-2");
    expect(finished).not.toBeNull();
    // The same control on a finished row goes to the same kind of place: its session, not the priority's page.
    expect(finished!.getAttribute("href")).toBe(`/conversation/${FINISHED}`);
    // A finished priority with no session still opens its page.
    expect(entryTitle(page.container, "pri-3")!.getAttribute("href")).toBe("/priorities/pri-3");
  } finally {
    await page.unmount();
  }
}, 30_000);
