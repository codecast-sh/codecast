import { expect, test } from "bun:test";
import { groupIdleNotifications } from "@codecast/shared/contracts";
import { typeLabels } from "../../notificationTypes";
import { NOTIFICATIONS } from "../../acmeWorld/notifications";
import { docsAnswers } from "../answers";

const rows = NOTIFICATIONS(1_800_000_000_000) as { _id: string; type: string; read: boolean; created_at: number }[];

test("the fixture bell holds more unread entries than it lists at once, one of them a folded group", () => {
  const entries = groupIdleNotifications(rows, (r) => r._id);
  const unread = entries.filter((e) => (e.kind === "group" ? e.unread > 0 : !e.row.read));
  expect(unread.length).toBeGreaterThan(20);
  const groups = entries.filter((e) => e.kind === "group");
  expect(groups).toHaveLength(1);
  expect(groups[0].kind === "group" && !!groups[0].digest && groups[0].rows.length).toBe(4);
  expect(rows.some((r) => r.read)).toBe(true);
});

test("its rows are newest first, each with its own id and a type the app knows", () => {
  expect(rows.map((r) => r.created_at)).toEqual(rows.map((r) => r.created_at).sort((a, b) => b - a));
  expect(new Set(rows.map((r) => r._id)).size).toBe(rows.length);
  expect(rows.filter((r) => !typeLabels[r.type]).map((r) => r.type)).toEqual([]);
});

test("the docs images ask for a quiet bell and get one", () => {
  expect(docsAnswers({ quietBell: true })["notifications:list"]({})).toEqual([]);
  expect(docsAnswers({ quietBell: false })["notifications:list"]({})).toHaveLength(rows.length);
});
