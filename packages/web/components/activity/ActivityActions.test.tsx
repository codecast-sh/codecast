// ct-105287: an own session that needs you, with no decision asked of the
// viewer, must not offer two buttons that go to the same place. Every action
// a row shows leads somewhere different.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { ActivityActions } from "./ActivityRow";
import type { ActivityItem } from "./activityModel";

const ID = "jx7ownneeds000000000000000000000";

const item = (over: Partial<ActivityItem> = {}) => ({
  id: ID,
  isOwn: true,
  status: "needs_you",
  outcomes: { prs: [], commits: [], tasks: [], decisions: [] },
  ...over,
}) as unknown as ActivityItem;

function actionHrefs(it: ActivityItem): string[] {
  const html = renderToStaticMarkup(<MemoryRouter><ActivityActions item={it} /></MemoryRouter>);
  return [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
}

describe("ActivityActions on an own needs_you session", () => {
  test("no two actions lead to the same conversation page", () => {
    const hrefs = actionHrefs(item());
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs).toEqual([...new Set(hrefs)]);
  });
});
