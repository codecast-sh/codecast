// A line the server wrote by itself is never listed, numbered or pinned as
// something the person typed.
import { describe, expect, test } from "bun:test";
import { toNavigatorRow } from "@codecast/convex/convex/userMessagesFilter";
import { buildNavigatorRows, mergeNavigatorSources, navigatorHeaderLabels, stickyEligibleIds } from "../messageNavigator";

const row = (n: number, content: string, client_id?: string) => ({ _id: `m${n}`, role: "user" as const, content, timestamp: n, ...(client_id ? { client_id } : {}) });
const THREAD = [
  row(1, "clear the stuck queue", "4f0c-typed-in-the-composer"),
  row(2, 'ct-7 ("Say what is blocking") is unblocked: ct-8 done. Nothing it waits on is open any more, so continue the work.', "task-wait:t7:closed"),
  row(3, 'ct-9 ("Say the right reason") was closed as done, which you waited on (cast state --on ct-9). Continue the work that waited on it.', "waiting-on:task:ct-9:closed:done:1"),
  row(4, "ct-9 still looks wrong to me"),
];

describe("the server's own lines in the message list", () => {
  const served = THREAD.map((m) => toNavigatorRow(m));
  const sources = {
    "from the server's list": mergeNavigatorSources(served, undefined),
    "from the loaded transcript": mergeNavigatorSources(undefined, THREAD),
    "from a list cached before rows said who sent them": mergeNavigatorSources(served.map(({ queued: _, ...m }) => m), THREAD),
  };
  for (const [name, source] of Object.entries(sources)) {
    test(name, () => {
      const rows = buildNavigatorRows(source);
      expect(rows.map((r) => [r.kind, r.originalIndex])).toEqual([["user", 0], ["update", -1], ["update", -1], ["user", 1]]);
      expect(navigatorHeaderLabels(rows)).toMatchObject({ humanCount: 2, chipLabel: "2 updates" });
      expect([...stickyEligibleIds(source)]).toEqual(["m1", "m4"]);
    });
  }
  test("the loaded transcript alone pins only what was typed", () => {
    expect([...stickyEligibleIds(THREAD)]).toEqual(["m1", "m4"]);
  });
});
