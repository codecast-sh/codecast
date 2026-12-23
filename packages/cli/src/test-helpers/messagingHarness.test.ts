import { expect, test } from "bun:test";
import { codexPaneConfig } from "./messagingHarness.js";

// Codex refuses a config that names a table twice and exits, which read as a
// key killing it (ct-117244). A folder is its own real path on Linux and a
// symlink's target on a Mac.
test("a codex pane's config trusts each folder once", () => {
  const trusted = (dirs: string[]) => codexPaneConfig("http://x", dirs).split("\n").filter((l) => l.startsWith("[projects."));
  expect(trusted(["/tmp/a", "/tmp/a"])).toEqual(['[projects."/tmp/a"]']);
  expect(trusted(["/tmp/a", "/private/tmp/a"])).toEqual(['[projects."/tmp/a"]', '[projects."/private/tmp/a"]']);
});
