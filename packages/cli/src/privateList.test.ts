import { expect, test } from "bun:test";
import { listPrivateSessions, type PrivatePage } from "./privateList";

const row = (n: number) => ({ session_id: `session-${n}`, short_id: `jx7000${n}`, title: `Session ${n}`, updated_at: 1, message_count: n });

test("prints every page as it arrives, following the cursor to the end", async () => {
  const pages: Record<string, PrivatePage> = {
    start: { conversations: [row(1), row(2)], cursor: "a" },
    // A page can come back empty before the end: the byte limit cuts pages where it falls.
    a: { conversations: [], cursor: "b" },
    b: { conversations: [row(3)], cursor: null },
  };
  const lines: string[] = [];
  const printedBefore: number[] = [];
  const count = await listPrivateSessions(async (cursor) => {
    printedBefore.push(lines.filter((l) => l.includes("session-")).length);
    return pages[cursor ?? "start"];
  }, (l) => lines.push(l));
  expect(count).toBe(3);
  expect(printedBefore).toEqual([0, 2, 2]);
  expect(lines.filter((l) => l.includes("session-"))).toEqual(["  session-1  jx70001", "  session-2  jx70002", "  session-3  jx70003"]);
  expect(lines.at(-1)).toBe("3 private conversations");
});

test("says so when there are none", async () => {
  const lines: string[] = [];
  expect(await listPrivateSessions(async () => ({ conversations: [], cursor: null }), (l) => lines.push(l))).toBe(0);
  expect(lines.join("\n")).toContain("No private conversations found.");
});
