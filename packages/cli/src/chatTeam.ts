// The team a chat command acts in when it runs in a personal session.
//
// A personal session (one in a folder mapped to no team, such as ~/.claude)
// reads and writes its own workspace, but the personal workspace has no chat.
// The active team is only where the person last looked, so it cannot decide
// where `cast chat dm @ashot` goes either. What the command names decides: the
// one team whose chat holds those people, or that #channel.

import { isConvexId } from "@codecast/shared/entities";
import { workspaceHasFeature, type WorkspaceRoster } from "./resolveWorkspace.js";

export type ChatLookup = {
  channels: (teamId: string) => Promise<Array<{ name?: string }>>;
  people: (teamId: string) => Promise<Array<{ handle?: string | null; is_you?: boolean }>>;
};

/**
 * The team holding what `ref` names: `@a,@b` (every one of them a member) or
 * `#name` (a channel by that name). Returns null when the ref names nothing to
 * look for (a channel id) or no team holds it, so the caller keeps its own
 * default and its own "not found" message. Several teams holding it is an
 * error naming them, since picking one would be a guess.
 */
export async function teamHoldingChatRef(
  roster: WorkspaceRoster,
  ref: string,
  lookup: ChatLookup,
): Promise<{ teamId: string } | { error: string } | null> {
  const trimmed = ref.trim();
  const handles = trimmed.startsWith("@")
    ? trimmed.split(",").map((h) => h.trim().replace(/^@/, "").toLowerCase()).filter(Boolean)
    : null;
  const channel = handles ? null : trimmed.replace(/^#/, "").toLowerCase();
  if (!handles && (!channel || (!trimmed.startsWith("#") && isConvexId(trimmed)))) return null;

  const teams = roster.teams.filter((t) => workspaceHasFeature(roster, { kind: "team", teamId: t._id }, "chat"));
  if (handles) {
    // The caller is in every one of their teams, so their own handle picks none:
    // `@<self>` (a session writing to or reading from its person) keeps the default.
    const rosters = await Promise.all(teams.map((t) => lookup.people(t._id).catch(() => [])));
    const self = new Set(rosters.flat().filter((p) => p.is_you).map((p) => String(p.handle ?? "").toLowerCase()));
    const others = handles.filter((h) => !self.has(h));
    if (!others.length) return null;
    const hits = teams.filter((_, i) => {
      const known = new Set(rosters[i].map((p) => String(p.handle ?? "").toLowerCase()));
      return others.every((h) => known.has(h));
    });
    return pick(hits, others.map((h) => `@${h}`).join(", "));
  }
  const holds = await Promise.all(teams.map(async (t) => {
    try {
      return (await lookup.channels(t._id)).some((c) => String(c.name ?? "").toLowerCase() === channel);
    } catch {
      return false;
    }
  }));
  return pick(teams.filter((_, i) => holds[i]), `#${channel}`);
}

function pick(hits: WorkspaceRoster["teams"], what: string): { teamId: string } | { error: string } | null {
  if (hits.length === 1) return { teamId: hits[0]._id };
  if (hits.length === 0) return null;
  return { error: `${what} is in more than one of your teams: ${hits.map((t) => t.name).join(", ")}. Pass --team <name>.` };
}
