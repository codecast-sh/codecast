// What a task row and a board card show of their tracker: nothing new while
// the prop is unset, the tracker's mark on every row of a mixed list, and only
// the identifier where the list is one tracker.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { TaskItem } from "../../store/inboxStore";
import type { ItemRowState } from "../ListRowShell";
import { TaskIssueLink } from "./IssueLink";
import { TaskRow, KanbanCard } from "./TaskRow";

const noop = () => {};
const state: ItemRowState = {
  isFocused: false, isSelected: false, isEditing: false,
  onClick: noop, onSelect: noop, onContextMenu: noop, onEditDone: noop, onTitleCommit: noop, onOpenPalette: noop,
};
const own = { _id: "t1", short_id: "ct-own", title: "Own", task_type: "task", status: "open", priority: "high", source: "human", created_at: 1, updated_at: 1 } as TaskItem;
const synced = { ...own, _id: "t2", short_id: "ct-hub", title: "Synced", external: { provider: "github", id: "9", identifier: "acme/api#9", url: "https://t.test/9", remote_updated_at: 1, synced_at: 1 } } as TaskItem;
const wrap = (node: React.ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
const row = (task: TaskItem, trackerIcon?: boolean) => wrap(<TaskRow task={task} state={state} onFilterLabel={noop} trackerIcon={trackerIcon} />);
const card = (task: TaskItem, trackerIcon?: boolean) => wrap(<KanbanCard task={task} onFilterLabel={noop} onClick={noop} onContextMenu={noop} trackerIcon={trackerIcon} />);
const svgsIn = (html: string, identifier: string) => html.match(new RegExp(`<a[^>]*>(?:(?!</a>).)*${identifier}`, "s"))?.[0].includes("<svg") ?? null;

for (const [name, draw] of [["TaskRow", row], ["KanbanCard", card]] as const) {
  test(`${name}: unset leaves a codecast row bare and a synced row with its glyph`, () => {
    expect(draw(own)).not.toContain("data-tracker");
    expect(svgsIn(draw(synced), "acme/api#9")).toBe(true);
  });

  test(`${name}: a mixed list marks codecast's own task and keeps the synced glyph once`, () => {
    expect(draw(own, true)).toContain('data-tracker="codecast"');
    expect(svgsIn(draw(synced, true), "acme/api#9")).toBe(true);
    expect(draw(synced, true)).not.toContain("data-tracker");
  });

  test(`${name}: one tracker drops the glyph and keeps the identifier`, () => {
    const html = draw(synced, false);
    expect(html).toContain("acme/api#9");
    expect(svgsIn(html, "acme/api#9")).toBe(false);
    expect(draw(own, false)).not.toContain("data-tracker");
  });
}

test("IssueLink shows its glyph by default and the identifier alone without it", () => {
  const external = synced.external!;
  expect(svgsIn(renderToStaticMarkup(<TaskIssueLink external={external} />), "acme/api#9")).toBe(true);
  expect(svgsIn(renderToStaticMarkup(<TaskIssueLink external={external} icon={false} />), "acme/api#9")).toBe(false);
});
