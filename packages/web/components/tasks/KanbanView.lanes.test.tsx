// A board grouped by a read-only axis (the tracker) draws a lane per value, and
// a card dropped on another lane's column changes nothing.
// Run: cd packages/web && bun test --isolate components/tasks/KanbanView.lanes.test.tsx
import { expect, mock, test } from "bun:test";
import { fixtureId, installDom, installMissingBackend, mountSurface, seedViewer } from "../../test-helpers/missingBackend";

installDom("https://app.test/tasks");
await installMissingBackend();
await seedViewer();

const React = await import("react");
const act: (cb: () => unknown) => Promise<void> = (React as any).act;
const { MemoryRouter } = await import("react-router");
const { KanbanView } = await import("./KanbanView");
const { DEFAULT_TASK_STATUSES } = await import("@codecast/shared/tasks");
const { orderedStatuses } = await import("../../lib/taskStatuses");

const now = Date.now();
const card = (tag: string, title: string, provider?: string) => ({
  _id: fixtureId(tag), short_id: `ct-${tag}`, title, status: "open", priority: "medium", task_type: "task", created_at: now, updated_at: now,
  ...(provider ? { external: { provider, id: tag, identifier: `${provider}#1`, url: "https://t.test", remote_updated_at: now, synced_at: now } } : {}),
}) as any;
const own = card("own", "Own card");
const hub = card("hub", "Hub card", "github");
const statuses = orderedStatuses(DEFAULT_TASK_STATUSES);
const laneOf = (t: any) => t.external?.provider ?? "codecast";
const lanes = [{ key: "codecast", label: "codecast" }, { key: "github", label: "GitHub", canAdd: false }];

function board(onStatusChange: (t: any, s: string) => void, withLanes: boolean, more: Record<string, unknown> = {}) {
  return (
    <MemoryRouter>
      <KanbanView
        statuses={statuses}
        onFilterLabel={() => {}}
        grouped={{ open: [own, hub] }}
        keyFor={(t) => t.status}
        hiddenStatuses={new Set()}
        onToggleHidden={() => {}}
        onCardClick={() => {}}
        onContextMenu={() => {}}
        onAddTask={() => {}}
        onStatusChange={onStatusChange}
        onReorder={() => {}}
        {...(withLanes ? { lanes, laneOf } : {})}
        {...more}
      />
    </MemoryRouter>
  );
}

/** A drag from `card` onto the `status` column of lane `lane` (null: the one board), as the browser sends it. */
async function drag(container: HTMLElement, title: string, lane: string | null, status: string) {
  const dt = { data: {} as Record<string, string>, setData(k: string, v: string) { this.data[k] = v; }, getData(k: string) { return this.data[k] ?? ""; }, types: [] as string[], effectAllowed: "", dropEffect: "" };
  const cardEl = [...container.querySelectorAll<HTMLElement>("[draggable=true]")].find((el) => el.textContent?.includes(title))!;
  const scope = lane === null ? container : container.querySelector(`section[aria-label="${lane}"]`)!;
  // The column whose header names the status, within the lane.
  const column = [...scope.querySelectorAll<HTMLElement>("div")].find((el) => el.className.includes("w-[272px]") && el.textContent?.toLowerCase().includes(status))!;
  const fire = async (el: Element, type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    (e as any).dataTransfer = dt;
    await act(async () => { el.dispatchEvent(e); });
    return e;
  };
  await fire(cardEl, "dragstart");
  // A column takes the drop by cancelling dragover: the pointer then says "move".
  const over = await fire(column, "dragover");
  await fire(column, "drop");
  await fire(cardEl, "dragend");
  return over.defaultPrevented;
}

test("a board with lanes draws a lane per value holding only its own cards", async () => {
  const page = await mountSurface(board(() => {}, true));
  try {
    const lane = (name: string) => page.container.querySelector(`section[aria-label="${name}"]`)!;
    expect(lane("codecast").textContent).toContain("Own card");
    expect(lane("codecast").textContent).not.toContain("Hub card");
    expect(lane("GitHub").textContent).toContain("Hub card");
    expect(lane("GitHub").textContent).not.toContain("Own card");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a card dropped on another lane's column changes nothing; in its own lane it moves", async () => {
  const moved = mock((_t: any, _s: string) => {});
  const page = await mountSurface(board(moved, true));
  try {
    // Another lane's column is no drop target: it does not take the dragover either.
    expect(await drag(page.container, "Hub card", "codecast", "progress")).toBe(false);
    expect(moved).not.toHaveBeenCalled();
    expect(await drag(page.container, "Hub card", "GitHub", "progress")).toBe(true);
    expect(moved).toHaveBeenCalledTimes(1);
    expect(moved.mock.calls[0][0].short_id).toBe("ct-hub");
  } finally {
    await page.unmount();
  }
}, 60_000);

test("a board without lanes is the one board it was, and a drop moves the card", async () => {
  const moved = mock((_t: any, _s: string) => {});
  const page = await mountSurface(board(moved, false));
  try {
    expect(page.container.querySelector("section[aria-label]")).toBeNull();
    await drag(page.container, "Hub card", null, "progress");
    expect(moved).toHaveBeenCalledTimes(1);
  } finally {
    await page.unmount();
  }
}, 60_000);

test("lanes share a column's page of cards, so a board with lanes mounts no more than the one board", async () => {
  const many = Array.from({ length: 120 }, (_, i) => card(`m${i}`, `Many ${i}.`, i % 2 ? "github" : undefined));
  const shown = (c: Element) => many.filter((t) => c.textContent?.includes(t.title)).length;
  for (const withLanes of [false, true]) {
    const page = await mountSurface(board(() => {}, withLanes, { grouped: { open: many } }));
    try {
      expect(shown(page.container)).toBe(50);
      const more = [...page.container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Show "))!;
      await act(async () => { more.click(); });
      expect(shown(page.container)).toBe(withLanes ? 75 : 100);
    } finally {
      await page.unmount();
    }
  }
}, 60_000);

test("a board that would not show a new task offers no Add task", async () => {
  for (const canAdd of [true, false]) {
    const page = await mountSurface(board(() => {}, false, { canAdd }));
    try {
      expect(!!page.container.querySelector('button[aria-label="Add task"]')).toBe(canAdd);
    } finally {
      await page.unmount();
    }
  }
}, 60_000);

test("grouped by tracker with nothing to show, the board is its empty columns with Add task, not a blank page", async () => {
  const page = await mountSurface(board(() => {}, false, { lanes: [], laneOf, grouped: {} }));
  try {
    expect(page.container.querySelectorAll("section[aria-label]")).toHaveLength(0);
    expect(page.container.textContent).toContain("No tasks");
    expect(page.container.querySelector('button[aria-label="Add task"]')).not.toBeNull();
  } finally {
    await page.unmount();
  }
}, 60_000);
