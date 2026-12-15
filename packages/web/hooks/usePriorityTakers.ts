// Whom a team priority can be passed to: its team's people but its owner and
// you, never an agent account. Its team need not be the workspace open in
// this window, whose roster is the only one the store keeps, so its people
// are fed into `priorityTakers` while its Pass to… is open (priorities.takers),
// and the open workspace's roster answers at once when it is that team. Null
// until one of them has answered. The row stays in the store for the next open.
import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore } from "../store/inboxStore";
import { activeTeamIdOf, teamMembersOf } from "../lib/activeTeam";
import type { PriorityTaker } from "../lib/priorities";
import { memberListSig, rosterIdentity } from "./useTeamRoster";
import { useSyncCollection } from "./useSyncCollection";

type Fed = { _id: string; people: Array<{ _id: string; name: string; image: string | null }> };
const feedOpts = { select: (row: unknown) => (row ? [row] : null) };
const fedOf = (s: any, shortId: string): Fed | undefined => s.priorityTakers?.[shortId];

export function usePriorityTakers(row: Pick<PriorityRow, "short_id" | "workspace" | "user_id">): PriorityTaker[] | null {
  const team = row.workspace.startsWith("team:") ? row.workspace.slice(5) : "";
  useSyncCollection("priorityTakers", api.priorities.takers, team ? { short_id: row.short_id } : "skip", feedOpts);
  const rosterSig = useInboxStore((s) => (team && activeTeamIdOf(s) === team ? memberListSig(teamMembersOf(s)) : ""));
  const fedSig = useInboxStore((s) => { const fed = fedOf(s, row.short_id); return fed ? `fed:${fed.people.map((p) => `${p._id}|${p.name}|${p.image ?? ""}`).join(",")}` : ""; });
  return useMemo(() => {
    if (!team) return [];
    if (!rosterSig && !fedSig) return null;
    const s = useInboxStore.getState();
    const out = new Map<string, PriorityTaker>();
    if (rosterSig) {
      for (const m of rosterIdentity(teamMembersOf(s))) {
        if (m.is_bot || m.role) continue;
        out.set(String(m._id), { id: String(m._id), name: m.name || m.github_username || m.email?.split("@")[0] || "A teammate", image: m.image ?? m.github_avatar_url ?? null });
      }
    }
    for (const p of fedOf(s, row.short_id)?.people ?? []) out.set(p._id, { id: p._id, name: p.name, image: p.image });
    out.delete(row.user_id);
    if (s.currentUser?._id) out.delete(String(s.currentUser._id));
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [team, rosterSig, fedSig, row.short_id, row.user_id]);
}
