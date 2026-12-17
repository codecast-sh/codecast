import { expect, test } from "bun:test";
import { formatViewed, readViewed, type ViewedPage } from "./viewedCommand";

const CONV = "k".repeat(32);

test("readViewed follows the cursor to the end and reports unix seconds", async () => {
  const pages: ViewedPage[] = [
    { views: [{ at: 1_795_389_100_123, until: 1_795_389_340_999, closed_by: "idle", session: "jx7a", conversation_id: CONV, surface: "desktop" }], next: "cur-1" },
    { views: [{ at: 1_795_389_400_500, until: null, closed_by: null, session: "jx7b", conversation_id: CONV, surface: "ios" }], next: null },
  ];
  const bodies: Record<string, unknown>[] = [];
  const report = await readViewed(async (body) => { bodies.push(body); return pages.shift()!; }, 1_795_379_200_000, 1_795_390_000_500);
  expect(bodies).toEqual([{ since: 1_795_379_200_000 }, { since: 1_795_379_200_000, cursor: "cur-1" }]);
  expect(report).toEqual({
    now: 1_795_390_000,
    since: 1_795_379_200,
    views: [
      { at: 1_795_389_100, until: 1_795_389_340, closed_by: "idle", session: "jx7a", conversation_id: CONV, surface: "desktop" },
      { at: 1_795_389_400, until: null, closed_by: null, session: "jx7b", conversation_id: CONV, surface: "ios" },
    ],
  });
});

test("readViewed refuses an answer without a view list, so the reader fails closed", async () => {
  await expect(readViewed(async () => ({ error: "x" }) as any, 0, 1000)).rejects.toThrow(/without a list/);
});

test("formatViewed says when nothing was open, and marks a view still open", () => {
  expect(formatViewed({ now: 1, since: 0, views: [] })).toBe("No session open on any device in this window.");
  const line = formatViewed({ now: 1, since: 0, views: [{ at: 100, until: null, closed_by: null, session: "jx7a", conversation_id: CONV, surface: "web" }] });
  expect(line).toContain("jx7a");
  expect(line).toEndWith("open");
  const closed = formatViewed({ now: 1, since: 0, views: [{ at: 100, until: 160, closed_by: "idle", session: "jx7a", conversation_id: CONV, surface: "web" }] });
  expect(closed).toEndWith("60s, idle");
});
