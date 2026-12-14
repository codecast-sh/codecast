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
function seedPinned(...tags: string[]): () => void { return seedPinnedWith({}, ...tags); }
function seedPinnedWith(extra: Record<string, unknown>, ...tags: string[]): () => void {
  const pinned = {
    message_count: 40, status: "completed", updated_at: NOW - 10 * 60_000, last_turn_at: NOW - 11 * 60_000, user_id: VIEWER_ID,
    thread_state: `${PIN}\n${PIN_NEXT}`, thread_state_status: "dormant", thread_state_at: NOW - 10 * 60_000, thread_state_msg_count: 40, ...extra,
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

const hover = (el: Element) => act(async () => {
  el.dispatchEvent(new (window as any).MouseEvent("mouseover", { bubbles: true }));
  el.dispatchEvent(new (window as any).MouseEvent("mouseenter", { bubbles: false }));
  // A hover opens once the pointer moves (useHoverCard holds a still pointer's enter).
  el.dispatchEvent(new (window as any).MouseEvent("mousemove", { bubbles: true, movementX: 3 }));
});

test("a session with no pinned state draws no extra line, and task lines are unchanged", async () => {
  const rows = [row(3, "Cut eval spend", 1, [
    sess("nopin", "Eval cost reduction", "working", 0),
    task("ct-301", "Deploy drops the eval job", "open", "high"),
  ]), row(4, "Run by a quiet session", 2, [sess("quiet", "Quiet", "dormant", 1)], { session_run: true, session_id: fixtureId("quiet"), done_when: "It ships" })];
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    await settle();
    expect(page.container.querySelector("[data-item-pin]")).toBeNull();
    expect(page.container.querySelector("[data-own-pin]")).toBeNull();
    expect(block(page.container, "pri-3").querySelector('li[data-item="ct-301"]')!.textContent).toBe("Deploy drops the eval job1d");
  } finally {
    await page.unmount();
  }
}, 30_000);

test("hovering a session's line shows its whole pinned state, every line, in the line's hover card", async () => {
  const rows = [row(1, "Hire 15 freelancers", 1, [sess("push15", "Push to 15 freelancers", "working", 0)])];
  const clear = seedPinned("push15");
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    await settle();
    const line = block(page.container, "pri-1").querySelector('li[data-item="jx7push"] [data-item-link]')!.parentElement!;
    await hover(line);
    await page.waitFor(() => !!document.querySelector('[data-item-card="jx7push"] [data-pin-whole]'), 2000);
    const whole = document.querySelector('[data-item-card="jx7push"] [data-pin-whole]')!.textContent!;
    expect(whole).toContain(PIN);
    expect(whole).toContain(PIN_NEXT);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);

test("hovering a session-run priority's title shows its session's whole pinned state", async () => {
  const SESSION = fixtureId("prirun");
  const rows = [row(2, "Codecast Priorities", 1, [sess("prirun", "Codecast Priorities", "dormant", 1)], { session_run: true, session_id: SESSION, done_when: "Every priority's progress reads on the list" })];
  // Delivered, so it asks nobody: its work leaves it out, and its state reads under the goal line.
  const clear = seedPinnedWith({ thread_state_status: "done" }, "prirun");
  const page = await mount(<PrioritiesView rows={rows as any} history={HISTORY as any} layout="wide" />);
  try {
    await settle();
    const b = block(page.container, "pri-2");
    // Under the goal line, opening the session; not also listed among the work.
    expect(b.querySelector('li[data-item="jx7prir"]')).toBeNull();
    expect(b.querySelector("[data-own-pin]")!.getAttribute("href")).toBe(`/conversation/${SESSION}`);
    await hover(b.querySelector("[data-priority-title]")!.parentElement!);
    await page.waitFor(() => !!document.querySelector("[data-pin-whole]"), 2000);
    expect(document.querySelector("[data-pin-whole]")!.textContent).toContain(PIN_NEXT);
  } finally {
    clear();
    await page.unmount();
  }
}, 30_000);
