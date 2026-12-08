import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { addSessionOwner } from "./sessionOwnership";

// ct-107219. An agent handing a session to a teammate names them the way the
// team does, by their @handle (`cast teams members`, chat mentions). On a team
// without the in-development Session owners feature, `cast own <session>
// @krithik` reads the handle as a ROLE and refuses with "Session owners is not
// enabled for this team. A team admin can turn it on under Settings → Team."
// That blames a staff-only setting nobody on the team can turn on, while adding
// the same person by email works. The handoff relayed it as prose, and the new
// owner never got the session.
//
// A handoff by @handle either makes that person an owner, or its refusal leaves
// the setting out of it and names a step that does work.

const RUNNER = "u".repeat(31) + "a"; // Alex, whose agent runs the session
const KRITHIK = "u".repeat(31) + "k";
const CONV = "c".repeat(32);

function world() {
  const db = makeFakeDb({
    users: [
      { _id: RUNNER, name: "Alex", email: "alex@team.ai" },
      { _id: KRITHIK, name: "Krithik", email: "krithik@team.ai", notifications_enabled: true },
    ],
    // No session_owners feature: the team the handoff happened on.
    teams: [{ _id: "team", name: "Team", features: {} }],
    conversations: [{ _id: CONV, short_id: "jx7test", session_id: "session-test", user_id: RUNNER, team_id: "team", is_private: false, title: "Notetaker live transcript", status: "active" }],
    team_memberships: [RUNNER, KRITHIK].map((id) => ({ _id: `membership-${id}`, team_id: "team", user_id: id, role: "member" })),
    session_owners: [],
    session_team_owners: [],
    org_roles: [],
    notifications: [],
    push_outbox: [],
  });
  const ctx: any = {
    db,
    auth: { getUserIdentity: async () => ({ subject: `${RUNNER}|session`, tokenIdentifier: "test" }) },
    scheduler: { runAfter: async () => {} },
  };
  return { db, ctx };
}

describe("handing a session to a teammate by their @handle (ct-107219)", () => {
  test("makes them an owner, or refuses without blaming the Session owners setting and names a step that works", async () => {
    const { db, ctx } = world();
    let refusal: string | undefined;
    try {
      await (addSessionOwner as any)._handler(ctx, { session_id: CONV, owner: "@krithik", note: "Krithik owns it now" });
    } catch (e: any) {
      refusal = String(e?.message ?? e);
    }

    if (refusal === undefined) {
      const owners = (db._tables.session_owners ?? []).map((r: any) => r.user_id);
      expect(owners).toContain(KRITHIK);
      return;
    }
    // The setting is staff-only and in development: naming it gives the
    // recipient and the sender nothing they can do.
    expect(refusal).not.toMatch(/session owners/i);
    expect(refusal).not.toMatch(/not enabled|is off/i);
    // A step that works: their email, or the recipient claiming it themselves.
    expect(refusal).toMatch(/krithik@team\.ai|take ownership|cast own/i);
  });
});
