import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SHORTCUTS } from "../../shortcuts/registry";

// ct-104747: Defer and Sleeping each have a key that files the row and opens
// the next one (triage.park with advance). Mark done had neither: a menu click
// only, and the person picked the next row by hand. Done is a triage verb like
// the others, so it carries a bound chord, the menu item shows it, and that
// chord's handler parks the row as "done" through the advancing path.

const read = (rel: string) => readFileSync(join(import.meta.dir, rel), "utf8");

describe("Mark done files the row and opens the next one", () => {
  const menu = read("../menus/ObjectContextMenus.tsx");
  const item = menu.match(/<CtxItem((?:(?!<CtxItem)[\s\S])*?)>\s*Mark done\s*<\/CtxItem>/);
  const action = item?.[1].match(/shortcut="([^"]+)"/)?.[1];

  test("the session menu's Mark done item shows a shortcut", () => {
    expect(item).not.toBeNull();
    expect(action).toBeDefined();
  });

  test("that shortcut has a key binding", () => {
    expect(SHORTCUTS.some((s) => s.action === action)).toBe(true);
  });

  test("the bound action parks the row as done and advances", () => {
    const actions = read("../../shortcuts/actions.ts");
    const start = actions.indexOf(`useShortcutAction('${action}'`);
    expect(start).toBeGreaterThan(-1);
    const body = actions.slice(start, actions.indexOf("useShortcutAction(", start + 1));
    expect(body).toMatch(/triage\.park\(\s*id\s*,\s*["']done["']\s*,\s*["']key["']\s*,\s*advance\s*\)/);
  });
});
