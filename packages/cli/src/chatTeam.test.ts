import { describe, expect, test } from "bun:test";
import { teamHoldingChatRef, type ChatLookup } from "./chatTeam";
import type { WorkspaceRoster } from "./resolveWorkspace";

const CODECAST = "k57codecast000000000000000000000";
const UNION = "k57union0000000000000000000000000";
const OFF = "k57nochat000000000000000000000000";

// The pointer says Union, as it does when the person last looked at Union in the app.
const roster: WorkspaceRoster = {
  activeTeamId: UNION,
  teams: [
    { _id: CODECAST, name: "Codecast", features: { chat: true } as any },
    { _id: UNION, name: "Union", features: { chat: true } as any },
    { _id: OFF, name: "Quiet", features: { chat: false } as any },
  ],
};

const lookup: ChatLookup = {
  // The caller (jasonbenn) is in both chat teams, as the roster answers with is_you.
  people: async (t) => ({ [CODECAST]: [{ handle: "ashot" }, { handle: "jasonbenn", is_you: true }, { handle: "both" }], [UNION]: [{ handle: "riley" }, { handle: "jasonbenn", is_you: true }, { handle: "both" }], [OFF]: [{ handle: "quiet" }] })[t] ?? [],
  channels: async (t) => {
    if (t === UNION) throw new Error("FORBIDDEN");
    return t === CODECAST ? [{ name: "release" }, { name: "general" }] : [];
  },
};

describe("a chat command in a personal session acts in the team holding what it names", () => {
  test("people: the one team they are all in, whatever team is active", async () => {
    expect(await teamHoldingChatRef(roster, "@ashot", lookup)).toEqual({ teamId: CODECAST });
    expect(await teamHoldingChatRef(roster, "@Ashot,@jasonbenn", lookup)).toEqual({ teamId: CODECAST });
    expect(await teamHoldingChatRef(roster, "@riley", lookup)).toEqual({ teamId: UNION });
  });

  test("a channel by name: the one team that has it; a team whose lookup fails holds nothing", async () => {
    expect(await teamHoldingChatRef(roster, "#release", lookup)).toEqual({ teamId: CODECAST });
    expect(await teamHoldingChatRef(roster, "general", lookup)).toEqual({ teamId: CODECAST });
  });

  test("the caller's own handle picks no team: a session messaging or reading its person keeps the default", async () => {
    expect(await teamHoldingChatRef(roster, "@jasonbenn", lookup)).toBeNull();
    expect(await teamHoldingChatRef(roster, "@JasonBenn", lookup)).toBeNull();
    // Named with someone else, that someone decides.
    expect(await teamHoldingChatRef(roster, "@jasonbenn,@riley", lookup)).toEqual({ teamId: UNION });
  });

  test("held by several teams: an error naming them, never a guess", async () => {
    const held = await teamHoldingChatRef(roster, "@both", lookup);
    expect(held).toEqual({ error: expect.stringContaining("Codecast, Union") });
    expect((held as { error: string }).error).toContain("--team");
  });

  test("nothing to look for, or no team holds it: null, so the caller keeps its default and its own not-found message", async () => {
    expect(await teamHoldingChatRef(roster, "k57channel0000000000000000000000", lookup)).toBeNull();
    expect(await teamHoldingChatRef(roster, "@nobody", lookup)).toBeNull();
    // A team with chat off is never searched.
    expect(await teamHoldingChatRef(roster, "@quiet", lookup)).toBeNull();
  });
});
