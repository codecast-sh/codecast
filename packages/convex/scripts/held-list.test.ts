import { expect, setDefaultTimeout, test } from "bun:test";
import { pushRefusal, treeHold } from "./held-list";

// Loading the whole schema takes a busy machine more than bun's five seconds.
setDefaultTimeout(70_000);

// Red when a change or a revert takes the table out: nothing could be deployed from main then (held-list.ts says why).
test("this tree holds deletions and changes of the shared folders back", () => {
  expect(treeHold()).toBe("has");
});

test("a tree without the table is refused and says whom to ask; one that does not load is asked again", () => {
  expect(pushRefusal("has")).toBeNull();
  const lacks = pushRefusal("lacks")!;
  expect(lacks.retry).toBe(false);
  expect(lacks.reason).toContain("this tree has no table data_sync_held");
  expect(lacks.reason).toContain("ask the session with the infra lead role");
  expect(pushRefusal("unread")).toMatchObject({ retry: true, reason: expect.stringContaining("could not be loaded") });
});
