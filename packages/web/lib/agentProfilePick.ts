import { agentProfileInventory, agentProfileRowsOffered, type AgentProfileAgent } from "@codecast/shared/contracts/agentProfile";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import type { ClaudeProfilePick } from "./claudeProfilePick";

/**
 * The new-session picker's Codex or OpenCode profile choice: a stamp on the
 * blank stub, which createSessionFromStub folds into the create (the server
 * enforces the launch rules there). `profile: null` is the machine's own login.
 * A session the server already has is not offered a change.
 */
export function commitAgentProfilePick(opts: { agent: AgentProfileAgent; conversationId: string; next: ClaudeProfilePick }): void {
  const { agent, conversationId, next } = opts;
  if (isConvexId(conversationId)) return;
  const store = useInboxStore.getState();
  if (agent === "codex") store.setConversationCodexProfile(conversationId, next.profile, next.model);
  else store.setConversationOpencodeProfile(conversationId, next.profile, next.model);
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

/**
 * What the picker shows for a Codex or OpenCode session's profile: the rows to
 * switch (`"rows"`, a stub not yet created), only the profile an existing
 * session already runs under (`"locked"`: the server takes no profile change
 * for it, so the pill still says what runs and nothing else can be picked), or
 * nothing.
 */
export function agentProfileScopeMode(
  agent: AgentProfileAgent,
  conversationId: string,
  device: Parameters<typeof agentProfileRowsOffered>[0],
  currentProfile: string | null,
): "rows" | "locked" | null {
  if (agentProfileRowsOffered(device, agent, isConvexId(conversationId))) return "rows";
  return currentProfile && agentProfileInventory(device, agent)?.can_launch ? "locked" : null;
}
