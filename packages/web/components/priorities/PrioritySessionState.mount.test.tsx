// ct-111276: checking on a priority's session from /priorities took a full
// open and close of a side pane every time, because a session's line (and a
// priority its own session runs) says only its title, an age and a mark, never
// where the session stands. Proves: the session's pinned state (`cast state`,
// the line the inbox sidebar's card shows) reads on the list itself, without
// opening anything, both on a session's line under a priority and on a
// priority whose own session runs it while that session sleeps.
// Run: cd packages/web && bun test --isolate components/priorities/PrioritySessionState.mount.test.tsx
import { expect, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, seedViewer, VIEWER_ID } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { act } = (await import("react")) as any;
const { useInboxStore } = await import("../../store/inboxStore");
const { HISTORY, NOW, block, mount, row, sess, task } = await import("../../test-helpers/prioritiesList");
const { PrioritiesView } = await import("./PrioritiesPage");

const PIN = "The push to 15 has started: video recording is being built";
const PIN_NEXT = "Next: 20 freelancers invited, checks run at 3 PM";

/** Puts the sessions `tags` name in the store holding a pinned state, as the sidebar holds them. */
function seedPinned(...tags: string[]): () => void {
  const pinned = {
    message_count: 40, status: "completed", updated_at: NOW - 10 * 60_000, last_turn_at: NOW - 11 * 60_000, user_id: VIEWER_ID,
    thread_state: `${PIN}\n${PIN_NEXT}`, thread_state_status: "dormant", thread_state_at: NOW - 10 * 60_000, thread_state_msg_count: 40,
  };
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, ...Object.fromEntries(tags.map((t) => [fixtureId(t), { _id: fixtureId(t), title: t, ...pinned }])) } }));
  return () => useInboxStore.setState((s: any) => {
    const rest = { ...s.sessions };
    for (const t of tags) delete rest[fixtureId(t)];
    return { sessions: rest };
  });
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

test("a session's line under a priority shows where it stands (its pinned state), not only its title", async () => {
  const rows = [row(1, "Hire 15 freelancers", 1, [
    sess("push15", "Push to 15 freelancers", "working", 0),
    task("ct-101", "Record the intro video", "open", "high"),
  ])];
  const clear = seedPinned("push15");
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    await settle();
    const line = block(page.container, "pri-1").querySelector('li[data-item="jx7push"]') as HTMLElement;
    expect(line).not.toBeNull();
    expect(line.textContent).toContain(PIN);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);

test("a priority its own session runs shows that session's pinned state while it sleeps, without opening it", async () => {
  const SESSION = fixtureId("prirun");
  const rows = [row(2, "Codecast Priorities", 1, [
    sess("prirun", "Codecast Priorities", "dormant", 1),
    task("ct-201", "Show progress on the list", "open", "high"),
  ], { session_run: true, session_id: SESSION, done_when: "Every priority's progress reads on the list" })];
  const clear = seedPinned("prirun");
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    await settle();
    const b = block(page.container, "pri-2");
    // Its title opens the session; what the session last said of itself must read here too.
    expect((b.querySelector("[data-priority-title]") as HTMLAnchorElement).getAttribute("href")).toBe(`/conversation/${SESSION}`);
    expect(b.textContent).toContain(PIN);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);
