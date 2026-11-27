// The Done and Polish folds on /priorities keep what the viewer chose across a
// remount: a person who opened them finds them open on the next visit, and one
// who closed them again finds them closed (ct-102765, replay rp-28331).
// Run: cd packages/web && bun test --isolate components/priorities/PriorityFolds.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const React = await import("react");
const { DAY, NOW, block, mount, row, step, view } = await import("../../test-helpers/prioritiesList");
const { act } = React as any;

const r = row(11, "Sections", 1, [
  step("s1", "Open one", "critical"),
  step("s2", "Landed one", "critical", true, { done_at: NOW - DAY }),
  step("p1", "Polish done", "polish", true),
  step("p2", "Polish open", "polish"),
], { links: [] });

const heads = (b: HTMLElement) => [...b.querySelectorAll("[data-section]")].map((h) => `${h.getAttribute("data-section")}:${h.getAttribute("aria-expanded")}`);
const press = (b: HTMLElement, kind: string) => act(async () => { (b.querySelector(`[data-section="${kind}"]`) as HTMLElement).click(); });

test("Done and Polish opened on one visit are still open after the page remounts, and closed again stay closed", async () => {
  let page = await mount(view({ rows: [r] }));
  try {
    expect(heads(block(page.container, "pri-11"))).toEqual(["done:false", "polish:false"]);
    await press(block(page.container, "pri-11"), "polish");
    await press(block(page.container, "pri-11"), "done");
    expect(heads(block(page.container, "pri-11"))).toEqual(["done:true", "polish:true"]);
  } finally {
    await page.unmount();
  }
  // The person comes back to /priorities.
  page = await mount(view({ rows: [r] }));
  try {
    const b = block(page.container, "pri-11");
    expect(heads(b)).toEqual(["done:true", "polish:true"]);
    expect(b.querySelector('[data-section-open="done"] [data-milestone="s2"]')).not.toBeNull();
    expect(b.querySelector('[data-section-open="polish"] [data-milestone="p2"]')).not.toBeNull();
    // Closing them is kept too.
    await press(b, "done");
    await press(b, "polish");
  } finally {
    await page.unmount();
  }
  page = await mount(view({ rows: [r] }));
  try {
    expect(heads(block(page.container, "pri-11"))).toEqual(["done:false", "polish:false"]);
  } finally {
    await page.unmount();
  }
}, 60_000);
