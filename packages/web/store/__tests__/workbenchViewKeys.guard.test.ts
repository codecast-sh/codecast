import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { WEB_ROOT, codeLines, walkSources } from "../../lib/__tests__/sourceWalk";
import { WORKBENCH_VIEW_KEYS } from "../workbench";

// A layout carries every page's view (WORKBENCH_VIEW_KEYS). Pages keep their
// view under ui keys of their own, some outside the ClientUI type
// (activity_view, page_filters), so a new page's view is easy to miss: this
// finds every key the app reads or writes that is named like a view and fails
// on one that is neither carried nor left out here with its reason.

const NOT_A_VIEW = new Map<string, string>([
  ["simple_view", "a reading style setting, not one page's view"],
  ["sheet_filters", "a sheet tab's own filters, keyed by doc, owned by the doc"],
]);

const VIEWISH = /_(view|sort|filters?|group)$/;

function uiKeysInSource(): Set<string> {
  const keys = new Set<string>();
  for (const file of ["app", "components", "hooks", "lib", "store", "shortcuts"].flatMap((d) => walkSources(join(WEB_ROOT, d)))) {
    for (const { line } of codeLines(readFileSync(file, "utf8"))) {
      for (const m of line.matchAll(/clientState\.ui\)?\??\.([a-z][a-z0-9_]*)/g)) keys.add(m[1]);
      for (const m of line.matchAll(/as \w+ \| undefined\)\?\.([a-z][a-z0-9_]*)/g)) keys.add(m[1]);
      for (const m of line.matchAll(/updateClientUI\(\{([^}]*)/g)) {
        for (const k of m[1].matchAll(/(?:^|,)\s*([a-z][a-z0-9_]*)\s*:/g)) keys.add(k[1]);
      }
    }
  }
  const store = readFileSync(join(WEB_ROOT, "store/inboxStore.ts"), "utf8");
  const start = store.indexOf("export type ClientUI =");
  for (const m of store.slice(start, store.indexOf("\n};\n", start)).matchAll(/^\s+([a-z][a-z0-9_]*)\??:/gm)) keys.add(m[1]);
  return keys;
}

describe("layouts carry every page's view", () => {
  test("every view-named ui key is carried by a layout or left out with a reason", () => {
    const carried = new Set<string>(WORKBENCH_VIEW_KEYS);
    const keys = uiKeysInSource();
    // The scan itself still sees the keys that live outside ClientUI.
    expect(keys.has("activity_view") && keys.has("page_filters")).toBe(true);
    const missing = [...keys].filter((k) => VIEWISH.test(k) && !carried.has(k) && !NOT_A_VIEW.has(k)).sort();
    expect(missing).toEqual([]);
  }, 60_000);
});
