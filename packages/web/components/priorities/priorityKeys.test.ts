// The /priorities keys' guards: a focused rank handle keeps its arrows, a
// focused control keeps its Enter, a menu, dialog or popover over the page
// takes the keys, and the hook applies all three itself.
// Run: bun test components/priorities/priorityKeys.test.ts
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { inRankHandle, keepsOwnEnter, overlayOpen } from "./usePriorityKeys";

const page = new JSDOM(`<body>
  <li data-priority="pri-1">
    <button id="rank" data-rank-handle="pri-1">1</button>
    <a id="title" href="/priorities/pri-1"><span id="title-text">Title</span></a>
    <div id="line" role="button" tabindex="0"><span id="line-text">Milestone</span></div>
    <button id="done-head">Done 2</button>
    <div id="item" role="menuitem">Done</div>
    <input id="search" /><textarea id="note"></textarea><select id="pick"></select>
    <div id="edit" contenteditable="true"></div>
    <div id="plain" tabindex="-1">row</div>
  </li>
</body>`).window.document;
const at = (id: string) => page.getElementById(id);

describe("priority key guards", () => {
  test("the arrows leave a focused rank handle its re-rank", () => {
    expect(inRankHandle(at("rank"))).toBe(true);
    expect(inRankHandle(at("title"))).toBe(false);
    expect(inRankHandle(page.body)).toBe(false);
    expect(inRankHandle(null)).toBe(false);
  });

  test("Enter is a focused control's own", () => {
    for (const id of ["rank", "title", "title-text", "line", "line-text", "done-head", "item", "search", "note", "pick", "edit"]) {
      expect({ id, own: keepsOwnEnter(at(id)) }).toEqual({ id, own: true });
    }
    expect(keepsOwnEnter(at("plain"))).toBe(false);
    expect(keepsOwnEnter(page.body)).toBe(false);
    expect(keepsOwnEnter(null)).toBe(false);
  });

  test("the hook guards the walk and Enter itself", () => {
    const src = readFileSync(join(import.meta.dir, "usePriorityKeys.ts"), "utf8");
    expect(src).toMatch(/useShortcutAction\("priorities\.next", here\(walk\(h\.next\)\)\)/);
    expect(src).toMatch(/useShortcutAction\("priorities\.prev", here\(walk\(h\.prev\)\)\)/);
    expect(src).toMatch(/useShortcutAction\("priorities\.open", here\(enter\(h\.open\)\)\)/);
    expect(src).toMatch(/\(active && !overlayOpen\(\) \? fn\(\) : false\)/);
  });

  test("an open menu, dialog or popover over the page takes the keys; a closed one or a tooltip does not", () => {
    const doc = (html: string) => new JSDOM(`<body><main>page</main>${html}</body>`).window.document;
    expect(overlayOpen(doc(""))).toBe(false);
    // Radix popover content, as the correction popover renders it.
    expect(overlayOpen(doc('<div data-radix-popper-content-wrapper><div role="dialog" data-state="open" data-correct-popover></div></div>'))).toBe(true);
    expect(overlayOpen(doc('<div role="dialog" data-state="closed"></div>'))).toBe(false);
    expect(overlayOpen(doc('<div role="alertdialog" data-state="open"></div>'))).toBe(true);
    expect(overlayOpen(doc('<div role="menu" data-state="open"></div>'))).toBe(true);
    expect(overlayOpen(doc('<div data-radix-popper-content-wrapper><div role="tooltip" data-state="delayed-open">tip</div></div>'))).toBe(false);
  });
});
