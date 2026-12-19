import { agentProfileInventory, agentProfileRowsOffered, type AgentProfileAgent } from "@codecast/shared/contracts/agentProfile";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import type { ClaudeProfilePick } from "./claudeProfilePick";

/**
 * The new-session picker's Codex profile choice: a stamp on the blank stub,
 * which createSessionFromStub folds into the create (the server enforces the
 * launch rules there). `profile: null` is the machine's own login. A session
 * the server already has is not offered a change.
 */
export function commitCodexProfilePick(opts: { conversationId: string; next: ClaudeProfilePick }): void {
  const { conversationId, next } = opts;
  if (isConvexId(conversationId)) return;
  useInboxStore.getState().setConversationCodexProfile(conversationId, next.profile, next.model);
}

/**
 * What a machine's profile rows for one agent branch on, as one short string:
 * the report's content hash (the daemon rewrites it only when the profile list
 * changes), whether it can launch, and the person's looks for that agent. The
 * roster row itself changes with every heartbeat, so a subscriber compares this
 * instead of the row.
 */
export function agentProfileRowSig(
  row: { codex_profiles?: { hash?: string; can_launch?: boolean }; opencode_profiles?: { hash?: string; can_launch?: boolean }; agent_profile_looks?: Partial<Record<AgentProfileAgent, unknown>> } | undefined,
  agent: AgentProfileAgent,
): string {
  if (!row) return "";
  const report = agent === "codex" ? row.codex_profiles : row.opencode_profiles;
  const looks = row.agent_profile_looks?.[agent];
  return `${report?.hash ?? ""}|${report?.can_launch ? 1 : 0}|${looks ? JSON.stringify(looks) : ""}`;
}

/** Whether the picker offers Codex profile rows for this session on this machine: new sessions only. */
export function codexProfileRowsOffered(conversationId: string, device: Parameters<typeof agentProfileRowsOffered>[0]): boolean {
  return agentProfileRowsOffered(device, "codex", isConvexId(conversationId));
}

/**
 * What the picker shows for a Codex session's profile: the rows to switch
 * (`"rows"`, a stub not yet created), only the profile an existing session
 * already runs under (`"locked"`: the server takes no profile change for it, so
 * the pill still says what runs and nothing else can be picked), or nothing.
 */
export function codexProfileScopeMode(
  conversationId: string,
  device: Parameters<typeof agentProfileRowsOffered>[0],
  currentProfile: string | null,
): "rows" | "locked" | null {
  if (codexProfileRowsOffered(conversationId, device)) return "rows";
  return currentProfile && agentProfileInventory(device, "codex")?.can_launch ? "locked" : null;
}
