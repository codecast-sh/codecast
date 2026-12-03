// ct-105184: the ownership menu offers to file a session private to its owner
// under a team role, and the server refuses that move every time
// (sessionOwnership.performReparentSession -> lib/sessionTell.roleMayHoldSession:
// a team role holds only a session its team can see). The menu must offer the
// roles the server will accept, so a private session sees no team role.
// Mounted on a client root: a server render reads the store's initial state
// (getServerSnapshot), so it never sees the row the test writes.
import { afterAll, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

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

async function offeredHandles(row: Record<string, unknown>): Promise<string[]> {
  useInboxStore.setState({ sessions: { s1: { _id: "s1", user_id: "u_me", ...row } } } as any);
  let out: string[] = [];
  function Probe() {
    out = useSessionRoleFacts("s1").liveRoles.map((r: any) => r.handle);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return out.sort();
}

describe("ownership menu offers only roles the server lets hold the session", () => {
  test("a session private to its owner is not offered the team's role", async () => {
    expect(await offeredHandles({ team_id: TEAM, is_private: true, team_visibility: "private" })).toEqual(["my-helper"]);
  });

  test("a session the team can see is still offered the team's role", async () => {
    expect(await offeredHandles({ team_id: TEAM, is_private: false, team_visibility: "full" })).toEqual(["head-of-hackathon", "my-helper"]);
  });
});
