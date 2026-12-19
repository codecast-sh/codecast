import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { claudeProfileRowsOffered } from "./claudeProfileLook";

const device = (over: Record<string, unknown> = {}) => ({ claude_profiles: { hash: "h", can_launch: true, profiles: [{ id: "claude-go", models: [] }], ...over } }) as any;
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("claudeProfileRowsOffered", () => {
  test("a new session is offered the rows on any machine that can launch a profile", () => {
    expect(claudeProfileRowsOffered(device(), false)).toBe(true);
    expect(claudeProfileRowsOffered(device({ can_launch: false }), false)).toBe(false);
    expect(claudeProfileRowsOffered(device({ profiles: [] }), false)).toBe(false);
    expect(claudeProfileRowsOffered(undefined, false)).toBe(false);
  });

  test("a session already on the server is offered them only where the daemon follows a profile change", () => {
    expect(claudeProfileRowsOffered(device(), true)).toBe(false);
    expect(claudeProfileRowsOffered(device({ live_profile: false }), true)).toBe(false);
    expect(claudeProfileRowsOffered(device({ live_profile: true }), true)).toBe(true);
    expect(claudeProfileRowsOffered(device({ live_profile: true, can_launch: false }), true)).toBe(false);
  });

  test("web and phone both ask it, so the two cannot drift", () => {
    expect(read("../../web/lib/claudeProfilePick.ts")).toContain("claudeProfileRowsOffered(device, isConvexId(conversationId))");
    // The sheet asks through its profile helper, which asks the shared rule.
    const sheet = read("../../mobile/components/session/NewSessionSheet.tsx");
    expect(sheet).toContain("newSessionProfile(agentId, selectedDevice,");
    expect(sheet).not.toContain("launchableClaudeProfiles(");
    expect(read("../../mobile/lib/newSessionProfile.ts")).toContain("claudeProfileRowsOffered(device, false)");
  });
});
