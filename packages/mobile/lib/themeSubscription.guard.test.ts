// THEME SUBSCRIPTION GUARD.
//
// A sheet built with `themedStyles(...)` is read while a component renders, so it
// paints from the palette of that moment. The component repaints on a light/dark
// or look switch only when it subscribes through a theme hook. Without one it keeps
// the old colors (white text on a white card) until something else draws it again.
// When this fails, call `useTheme()` in each component of the file that reads the
// sheet.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HOOK = /\b(useTheme|useActiveScheme|useAppearanceKey|useActiveLook|useHostedTheme)\(/;

const files = ["components", "app"]
  .flatMap((dir) => readdirSync(join(ROOT, dir), { recursive: true }).map((f) => join(dir, String(f))))
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ f, src: readFileSync(join(ROOT, f), "utf8") }));

/** Sheets a style module exports: its readers are the files that import the sheet by name. */
const shared = files
  .filter(({ f }) => f.endsWith(".ts"))
  .flatMap(({ f, src }) => [...src.matchAll(/export const (\w+) = themedStyles\(/g)].map((m) => ({ sheet: m[1], module: basename(f, ".ts") })));

const readsSheet = (src: string) =>
  /= themedStyles\(/.test(src) || shared.some(({ sheet, module }) => new RegExp(`import \\{[^}]*\\b${sheet}\\b[^}]*\\} from '[^']*/${module}'`).test(src));

describe("theme subscription", () => {
  const readers = files.filter(({ f, src }) => f.endsWith(".tsx") && readsSheet(src));

  test("the scan finds the files that read a themed sheet, their own or a shared one", () => {
    expect(shared.map((s) => s.sheet)).toEqual(expect.arrayContaining(["styles", "hostedStyles"]));
    const names = readers.map(({ f }) => f);
    expect(names).toContain("components/session/LabelPill.tsx");
    expect(names).toContain("components/auth/ServerList.tsx");
    expect(names.length).toBeGreaterThan(60);
  });

  test("each of them calls a theme hook", () => {
    expect(readers.filter(({ src }) => !HOOK.test(src)).map(({ f }) => f)).toEqual([]);
  });
});
