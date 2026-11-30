import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { notifyTeamSessionStart } from "./notifications";

const SAM = "user-sam";
const ADA = "user-ada";
const TEAM = "team-1";
const CONV = "conversations_1";

const OPTED_IN = { team_session_start: true };

async function notificationsFor(conv: Record<string, unknown>, adaPrefs: Record<string, unknown> | undefined = OPTED_IN) {
  const db = makeFakeDb({
    users: [
      { _id: SAM, name: "Sam" },
      { _id: ADA, name: "Ada", ...(adaPrefs ? { notification_preferences: adaPrefs } : {}) },
    ],
    team_memberships: [
      { _id: "tm_sam", team_id: TEAM, user_id: SAM, visibility: "summary" },
      { _id: "tm_ada", team_id: TEAM, user_id: ADA, visibility: "summary" },
    ],
    conversations: [{
      _id: CONV,
      user_id: SAM,
      team_id: TEAM,
      is_private: false,
      title: "Daily fleet sweep",
      started_at: Date.now(),
      ...conv,
    }],
    notifications: [],
  });
  await (notifyTeamSessionStart as any)._handler({ db }, { conversation_id: CONV, user_id: SAM });
  return db.query("notifications").collect();
}

describe("notifyTeamSessionStart", () => {
  test("a session a teammate started notifies a teammate who turned Team sessions on", async () => {
    expect(await notificationsFor({})).toHaveLength(1);
  });

  test("a trigger run never announces itself as a teammate starting to code", async () => {
    expect(await notificationsFor({ agent_task_id: "agent_tasks_1" })).toHaveLength(0);
  });
});

// ct-103841: a teammate starting a session is not the reader's work, so the
// bell stays quiet unless the reader chose Team sessions in Settings.
describe("team session notifications are off unless chosen", () => {
  test("a member with no stored preferences is not notified", async () => {
    expect(await notificationsFor({}, undefined)).toHaveLength(0);
  });

  test("a member whose preferences lack team_session_start is not notified", async () => {
    expect(await notificationsFor({}, { mention: true, permission_request: true })).toHaveLength(0);
  });

  test("a member who turned it off is not notified", async () => {
    expect(await notificationsFor({}, { team_session_start: false })).toHaveLength(0);
  });
});
