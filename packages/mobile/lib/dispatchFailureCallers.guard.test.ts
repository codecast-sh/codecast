import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The root line (components/DispatchFailureNotice) says a refused write in the
// web's words. A screen that catches the same refusal and says it again tells
// the person twice, so each asks wasDispatchFailureReported (web
// lib/dispatchBinding) first, as the web's own callers do. Each file below
// speaks for a store action's failure; a guard taken out drops its count.
const GUARDED: Array<[string, number]> = [
  ["app/_layout.tsx", 1],
  ["app/recording/[id].tsx", 1],
  ["app/run/[id].tsx", 3],
  ["app/session/[id].tsx", 5],
  ["components/AssignmentChip.tsx", 1],
  ["components/owners/OwnersSheetBody.tsx", 2],
  ["components/priorities/PriorityParts.tsx", 1],
  ["components/session/TagRequests.tsx", 1],
  ["components/settings/PhonePage.tsx", 3],
  ["components/settings/SettingsPages.tsx", 1],
  ["components/settings/VoicePage.tsx", 1],
];

describe("a screen that reports a failed store action stays quiet when the root line did", () => {
  for (const [file, count] of GUARDED) {
    test(file, () => {
      const source = readFileSync(`${import.meta.dir}/../${file}`, "utf8");
      expect(source.match(/wasDispatchFailureReported\(/g)?.length ?? 0).toBe(count);
    });
  }
});

describe("the root line", () => {
  const layout = readFileSync(`${import.meta.dir}/../app/_layout.tsx`, "utf8");

  // Before sign-in there is no account to speak for; after sign-out its pending line goes with the unmount.
  test("mounts only while the person is signed in", () => {
    expect(layout).toContain("{isAuthenticated ? <DispatchFailureNotice /> : null}");
    expect(layout.match(/<DispatchFailureNotice \/>/g)).toHaveLength(1);
  });
});
