// ct-102694: on /priorities a priority's title link must fill its row's title
// column, so a press in the space after the title (up to the day strip) opens
// the priority, as a milestone row's link fills its row (ROW_LINK in
// Connected.tsx). jsdom has no layout, so this reads what makes the space
// clickable: the element filling the head's minmax(0,1fr) column is the link,
// or the link inside it grows across the column (flex-1 / grow / w-full).
// Run: cd packages/web && bun test --isolate components/priorities/PriorityTitleFill.mount.test.tsx
import { expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/priorities");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
await installMissingBackend({ answers: {} });
await seedViewer();

const { useInboxStore } = await import("../../store/inboxStore");
const { ROWS, block, mount, view } = await import("../../test-helpers/prioritiesList");

const GROWS = /(^|\s)(flex-1|grow|flex-grow|flex-auto|w-full)(\s|$)/;

/** Whether the title link spans the whole title column of the priority's head. */
function linkFillsTitleColumn(li: HTMLElement): { fills: boolean; detail: string } {
  const head = li.querySelector("[data-priority-head]") as HTMLElement;
  const link = head.querySelector("[data-priority-title]") as HTMLElement;
  // The head's direct child holding the title: the minmax(0,1fr) column.
  let cell: HTMLElement = link;
  while (cell.parentElement && cell.parentElement !== head) cell = cell.parentElement;
  if (cell === link) return { fills: true, detail: "link is the column" };
  // Every element from the link up to the cell must stretch across its parent.
  for (let el: HTMLElement = link; el !== cell; el = el.parentElement!) {
    if (!GROWS.test(el.className)) return { fills: false, detail: `<${el.tagName.toLowerCase()} class="${el.className}"> is only as wide as its content` };
  }
  return { fills: true, detail: "link grows across the column" };
}

for (const layout of ["wide", "narrow"] as const) {
  test(`${layout}: a priority's title link fills the space beside the title up to the day strip`, async () => {
    useInboxStore.getState().syncTable("priorities", ROWS as any);
    const page = await mount(view({ rows: Object.values(useInboxStore.getState().priorities), layout }));
    try {
      for (const id of ["pri-1", "pri-2", "pri-3"]) {
        const { fills, detail } = linkFillsTitleColumn(block(page.container, id));
        expect(`${id}: ${detail}`).toBe(`${id}: ${fills ? detail : "link grows across the column"}`);
      }
    } finally {
      page.unmount?.();
    }
  });
}
