// ct-105184: the ownership menu offers to file a session private to its owner
// under a team role, and the server refuses that move every time
// (sessionOwnership.performReparentSession -> lib/sessionTell.roleMayHoldSession:
// a team role holds only a session its team can see). The menu must offer the
// roles the server will accept, so a private session sees no team role.
import { describe, expect, mock, test } from "bun:test";
import React from "react";
import { renderToString } from "react-dom/server";

const TEAM = "team_t";
const teamRole = { _id: "role_hack", handle: "head-of-hackathon", name: "Head of Hackathon", status: "active", team_id: TEAM };
const personalRole = { _id: "role_mine", handle: "my-helper", name: "My helper", status: "active" };

const realRoles = { ...(await import("../useOrgRoles")) };
mock.module("../useOrgRoles", () => ({
  ...realRoles,
  useOrgRoles: () => ({ roles: [teamRole, personalRole], workspace: null, roleBotUserIds: new Set<string>() }),
}));

const { useInboxStore } = await import("../../store/inboxStore");
const { useSessionRoleFacts } = await import("../useOwnersStoreEnv");

function offeredHandles(row: Record<string, unknown>): string[] {
  useInboxStore.setState({ sessions: { s1: { _id: "s1", user_id: "u_me", ...row } } } as any);
  let out: string[] = [];
  function Probe() {
    out = useSessionRoleFacts("s1").liveRoles.map((r: any) => r.handle);
    return null;
  }
  renderToString(<Probe />);
  return out.sort();
}

describe("ownership menu offers only roles the server lets hold the session", () => {
  test("a session private to its owner is not offered the team's role", () => {
    expect(offeredHandles({ team_id: TEAM, is_private: true, team_visibility: "private" })).toEqual(["my-helper"]);
  });

  test("a session the team can see is still offered the team's role", () => {
    expect(offeredHandles({ team_id: TEAM, is_private: false, team_visibility: "full" })).toEqual(["head-of-hackathon", "my-helper"]);
  });
});
