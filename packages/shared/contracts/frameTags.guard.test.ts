// A frame an agent reads is written by one of the formatters that take frame
// tags out of the text inside it (frameTags.ts). A template that opens one by
// hand anywhere else fails here: use the formatter, or add one that calls
// neutralizeFrameTags on everything it is given and a row for it in
// frameTags.test.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const PACKAGES = join(import.meta.dir, "../..");
const TAGS = [
  "session-message", "agent-message", "user-message", "task-comment", "decision-discussion", "line-chat", "teammate-message", "scheduled-task",
  "proposal-message", "chat-mention", "codecast-goal", "org-context", "mention-context", "history-priorities", "priorities", "thread-state",
  "worker-report", "waiting-session", "role-card", "area-change", "system-reminder", "task-reminder", "task-notification",
];
/** Files that write a frame, and what makes each safe. */
const WRITERS: Record<string, string> = {
  "shared/contracts/machineMessages.ts": "the formatters",
  "shared/contracts/roleCard.ts": "formatScheduledTask",
  "convex/convex/lib/roleRouteUp.ts": "adds only a URI-encoded JSON claim to formatScheduledTask output",
  "shared/contracts/sessionGoal.ts": "formatGoalMessage",
  "shared/contracts/orgWhere.ts": "orgContextBlock",
  "shared/contracts/prioritiesContextText.ts": "fixed text",
  "convex/convex/lib/prioritiesContextText.ts": "titles pass through neutralizeFrameTags",
  "cli/src/historyPriorities.ts": "lines pass through neutralizeFrameTags",
  "cli/src/threadStateHook.ts": "fixed text and a count",
  "cli/src/taskPulseHook.ts": "ids codecast wrote",
  "cli/src/parser.ts": "a transcript row for display, never a turn",
};
const OPENS = new RegExp(`(?:[\`"']|\\\\n|\\becho ")<(?:${TAGS.join("|")})(?:[ >]|\\$\\{)[^\\n]*(?:\\$\\{|\\$[A-Za-z]|[\`"'],?$|\\\\n)`);
const NOT_A_WRITER = /startsWith|includes\(|indexOf|IndexOf|PREFIXES|^\s*(?:\/\/|\*|\/\*)|\/\/.*<|const prefix = /;

function* sources() {
  for (const root of ["shared", "convex/convex", "cli/src", "web", "mobile"]) {
    for (const file of new Glob("**/*.{ts,tsx}").scanSync({ cwd: join(PACKAGES, root) })) {
      if (/node_modules|_generated|\.test\.|testkit|test-helpers|__tests__|__fixtures__|\bdist\b|acmeWorld|renderGallery|e2e|snippets/.test(file)) continue;
      yield `${root}/${file}`;
    }
  }
}

test("no file outside the formatters opens a frame by hand", () => {
  const found = new Set<string>();
  for (const file of sources()) {
    const text = readFileSync(join(PACKAGES, file), "utf8");
    if (!TAGS.some((t) => text.includes(`<${t}`))) continue;
    for (const line of text.split("\n")) if (OPENS.test(line) && !NOT_A_WRITER.test(line)) found.add(file);
  }
  expect([...found].filter((f) => !WRITERS[f])).toEqual([]);
  // The scan still sees the shapes it is for.
  for (const f of ["shared/contracts/machineMessages.ts", "shared/contracts/roleCard.ts", "cli/src/threadStateHook.ts"]) expect(found).toContain(f);
}, 30_000);

test("a composer send goes through personSendContent, which names a sender who is not an owner", () => {
  const callers = [...sources()].filter((f) => f.startsWith("convex/") && /\bcomposerSendContent\(/.test(readFileSync(join(PACKAGES, f), "utf8")));
  expect(callers.sort()).toEqual(["convex/convex/sendAttribution.ts", "convex/convex/teamSuggestions.ts"]);
}, 30_000);
