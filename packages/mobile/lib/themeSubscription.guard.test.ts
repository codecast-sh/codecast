// THEME SUBSCRIPTION GUARD.
//
// A file that builds its styles with `themedStyles(...)` paints from the
// palette that was active when it first rendered. It repaints on a light/dark
// or look switch only when one of its components subscribes through a theme
// hook, otherwise it stays unreadable (white text on a white card) until
// something else re-renders it. Every such file calls `useTheme()` (or one of
// the other appearance hooks) in a component. Add the call when this fails,
// never a file to LEGACY: that list is the files that predate the rule, and
// it only shrinks.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const HOOKS = /\b(useTheme|useActiveScheme|useAppearanceKey|useActiveLook)\(/;

const LEGACY = new Set([
  "components/session/StartLinkNotice.tsx",
  "components/TriggerDock.tsx",
  "components/priorities/HelpingOn.tsx",
  "components/priorities/EvaluatingSection.tsx",
  "components/priorities/RankColumn.tsx",
  "components/CodeText.tsx",
  "components/BottomSheet.tsx",
  "components/SharedBlockerCard.tsx",
  "components/nav/AppMenu.tsx",
  "components/session/RecentScreenshots.tsx",
  "components/nav/DrawerRow.tsx",
  "components/calls/CallThread.tsx",
  "components/decisions/DecisionThread.tsx",
  "components/session/SlashCommandPills.tsx",
  "components/session/OwnerComposerLines.tsx",
  "components/session/TagRequests.tsx",
  "components/session/MsgChip.tsx",
  "components/changes/ChangeGuideSteps.tsx",
  "components/changes/ChangeKind.tsx",
  "components/session/RecapPulse.tsx",
  "components/session/LabelPill.tsx",
  "components/session/OrchestratorIntro.tsx",
  "app/picture/[token].tsx",
]);

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...files(full));
    else if (name.endsWith(".tsx") && !name.endsWith(".test.tsx")) out.push(full);
  }
  return out;
}

const themed = ["components", "app"]
  .flatMap((d) => files(join(ROOT, d)))
  .map((f) => relative(ROOT, f))
  .filter((f) => /\bthemedStyles\(/.test(readFileSync(join(ROOT, f), "utf8")));

describe("theme subscription", () => {
  test("the scan sees the files that use themedStyles", () => {
    expect(themed.length).toBeGreaterThan(30);
    expect(themed).toContain("components/session/TemporaryChip.tsx");
  });

  test("every file with themedStyles calls a theme hook, or is a listed legacy file", () => {
    const missing = themed.filter((f) => !HOOKS.test(readFileSync(join(ROOT, f), "utf8")) && !LEGACY.has(f));
    expect(missing).toEqual([]);
  });

  test("a legacy file that now subscribes comes off the list", () => {
    const fixed = [...LEGACY].filter((f) => HOOKS.test(readFileSync(join(ROOT, f), "utf8")));
    expect(fixed).toEqual([]);
  });

  test("the temporary session screens subscribe", () => {
    for (const f of [
      "components/settings/RecentlyExpiredList.tsx",
      "components/session/NewSessionTemporaryRow.tsx",
      "components/session/TemporaryChip.tsx",
      "components/session/TemporaryNoticeBar.tsx",
    ]) {
      expect(HOOKS.test(readFileSync(join(ROOT, f), "utf8"))).toBe(true);
    }
  });
});
