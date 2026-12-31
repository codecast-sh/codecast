// A file that builds its styles with `themedStyles(...)` paints from the
// palette that was active when it first rendered. It repaints on a light/dark
// or look switch only when one of its components subscribes through a theme
// hook, otherwise it stays unreadable (white text on a white card) until
// something else re-renders it. The temporary session screens each call one.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HOOKS = /\b(useTheme|useActiveScheme|useAppearanceKey|useActiveLook)\(/;

test.each([
  "components/settings/RecentlyExpiredList.tsx",
  "components/session/NewSessionTemporaryRow.tsx",
  "components/session/TemporaryChip.tsx",
  "components/session/TemporaryNoticeBar.tsx",
])("%s subscribes to the theme", (file) => {
  const src = readFileSync(join(import.meta.dir, "..", file), "utf8");
  expect(src).toContain("themedStyles(");
  expect(src).toMatch(HOOKS);
});
