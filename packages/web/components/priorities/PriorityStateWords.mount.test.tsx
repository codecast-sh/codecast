// ct-102652: a milestone's state on the Priorities list reads at a glance.
// Each state a milestone line can show (Needs you, Working, Sleeping, Idle,
// Done) carries its word on screen beside its mark, in the wide and the phone
// layout, so nobody has to open "What the icons mean" to read the page. The
// Needs you word sits inside the same link as the yellow mark, and a mark that
// now carries its word is flagged labeled, so the legend leaves it out.
// Run: cd packages/web && bun test --isolate components/priorities/PriorityStateWords.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { useInboxStore } = await import("../../store/inboxStore");
const { MILESTONE_STATE_WORD } = await import("../../lib/priorityList");
const { VIEWER_ID, fixtureId } = await import("../../test-helpers/missingBackend");
const React = await import("react");
const { act } = React as any;
const { HOUR, NOW, block, links, mount, row, seedNeedsYou, sess, states, step, view } = await import("../../test-helpers/prioritiesList");

const r = row(41, "Every state", 1, [
  step("s1", "Alpha milestone", "critical"),
  step("s2", "Bravo milestone", "critical"),
  step("s3", "Charlie milestone", "critical"),
  step("s4", "Delta milestone", "critical"),
  step("s5", "Echo milestone", "critical", true),
], {
  links: [
    links("s1", [sess("wask01", "Asking session", "needs_you", 1)]),
    links("s2", [sess("wwork1", "Busy session", "working", 0)]),
    // A linked session the store does not hold sleeps.
    links("s3", [sess("wslp01", "Napping session", "dormant", 2)]),
    links("s4", [sess("widle1", "Resting session", "idle", 3)]),
    links("s5", []),
  ],
});

function seed() {
  const unseed = seedNeedsYou("wask01");
  const live = (tag: string, extra: Record<string, unknown>) => ({ _id: fixtureId(tag), title: tag, message_count: 3, updated_at: NOW - HOUR, ...extra });
  useInboxStore.getState().syncTable("sessions", [
    live("wwork1", { status: "active", is_thinking: true, last_heartbeat: NOW, updated_at: NOW }),
    // A finished session the viewer has read reads idle on its milestone.
    live("widle1", { status: "completed", user_id: VIEWER_ID, last_turn_at: NOW - HOUR, thread_state_status: "done", thread_state_at: NOW - HOUR }),
  ] as any, { isDelta: true });
  return unseed;
}

/** What a sighted person reads on a closed milestone line, beside its title: the text not hidden from view. */
function visibleBesideTitle(li: Element): string {
  const clone = li.cloneNode(true) as HTMLElement;
  clone.querySelectorAll("[data-milestone-title], .sr-only, [hidden], [aria-hidden=true]").forEach((n) => n.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

for (const layout of ["wide", "narrow"] as const) {
  test(`every milestone state shows its word beside its mark (${layout})`, async () => {
    const unseed = seed();
    const page = await mount(view({ rows: [r], layout }));
    try {
      const b = block(page.container, "pri-41");
      // A done milestone sits in the DONE fold: open it.
      await act(async () => { (b.querySelector('[data-section="done"]') as HTMLElement).click(); });
      const got = states(b);
      // The fixture draws one line per state the word must cover.
      expect(new Set(Object.values(got))).toEqual(new Set(["needs_you", "working", "dormant", "idle", "done"]));
      const words = Object.fromEntries([...b.querySelectorAll("li[data-milestone]")].map((li) => {
        const kind = li.getAttribute("data-state") as keyof typeof MILESTONE_STATE_WORD;
        return [kind, visibleBesideTitle(li).includes(MILESTONE_STATE_WORD[kind])];
      }));
      expect(words).toEqual({ needs_you: true, working: true, dormant: true, idle: true, done: true });
      // Needs you: the word is inside the link that opens the waiting session.
      const link = b.querySelector('li[data-state="needs_you"] [data-state-action="needs_you"]') as HTMLAnchorElement;
      expect(link.getAttribute("href")).toBe(`/conversation/${fixtureId("wask01")}`);
      expect(visibleBesideTitle(link)).toContain(MILESTONE_STATE_WORD.needs_you);
      // A mark drawn beside its word is labeled, so the legend leaves it out.
      const unlabeled = [...b.querySelectorAll<HTMLElement>("li[data-milestone] > [role=button] > [data-state] [data-mark], li[data-milestone] > [role=button] > [data-state][data-mark]")]
        .filter((m) => !m.hasAttribute("data-mark-labeled")).map((m) => m.dataset.mark);
      expect(unlabeled).toEqual([]);
    } finally {
      await page.unmount();
      unseed();
    }
  }, 60_000);
}
