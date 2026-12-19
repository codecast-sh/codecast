// Codex and OpenCode profiles on the client: what a person
// called, drew and colored each profile on a machine (the roster row's
// `agent_profile_looks`, by agent then profile id, whose server home is the
// device row), and which profile a blank session is set to start under (the
// session row's `codex_profile`, with the model id chosen from that profile's own
// list). The profile and its models are reported by the machine and never
// edited here.
//
// setAgentProfileLook rides `dispatch` to the side effect of the same name
// (convex claudeProfileLooks.ts), with the same rules as shared
// applyClaudeProfileLookChange. setConversationCodexProfile and setConversationOpencodeProfile are
// local stamps on a blank stub: createSessionFromStub folds it into the create. Claude's own
// looks and picks stay in claudeProfileSlice.
//
// Spread into the store (inboxStore), so it gains these without a line of its own.
import { applyClaudeProfileLookChange, type ClaudeProfileLookChange } from "@codecast/shared/contracts/claudeProfileLook";
import { isAgentProfileAgent, type AgentProfileAgent } from "@codecast/shared/contracts/agentProfile";
import { action } from "./mutativeMiddleware";

export interface AgentProfileSliceActions {
  setAgentProfileLook: (deviceId: string, agent: AgentProfileAgent, profileId: string, change: ClaudeProfileLookChange) => void;
  /** Blank Codex session: the profile it starts under (null = the machine's own
   *  login) and the profile's model id (null = the profile's own default).
   *  `prior` puts a refused pick back: the row's own `model` as it was before the pick. */
  setConversationCodexProfile: (id: string, profile: string | null, model?: string | null, prior?: { model?: string }) => void;
  /** The same for a blank OpenCode session. */
  setConversationOpencodeProfile: (id: string, profile: string | null, model?: string | null, prior?: { model?: string }) => void;
}

/** A session row's Codex or OpenCode profile, the way the create carries it and reconfigureSession's `<agent>_profile` writes it (convex codexProfileReconfigure, opencodeProfileReconfigure). */
export function paintAgentProfile(draft: any, agent: "codex" | "opencode", id: string, profile: string | null, model?: string | null, prior?: { model?: string }): void {
  for (const row of [draft.sessions[id], draft.conversations[id]] as any[]) {
    if (!row) continue;
    row[`${agent}_profile`] = profile ?? undefined;
    row[`${agent}_profile_model`] = profile && model ? model : undefined;
    // The server stamps the profile's own model id as the row's model too; with no profile the launch model starts over.
    row.model = prior ? prior.model : profile && model ? model : undefined;
  }
}

export function createAgentProfileSlice() {
  return {
    setAgentProfileLook: action(function (this: any, deviceId: string, agent: AgentProfileAgent, profileId: string, change: ClaudeProfileLookChange) {
      if (!isAgentProfileAgent(agent)) return;
      const row = this.machineRoster.find((d: any) => d.device_id === deviceId);
      if (!row) return;
      const looks = { ...(row.agent_profile_looks?.[agent] ?? {}) };
      const next = applyClaudeProfileLookChange(looks[profileId], change);
      if (next) looks[profileId] = next;
      else delete looks[profileId];
      const all = { ...(row.agent_profile_looks ?? {}) };
      if (Object.keys(looks).length > 0) all[agent] = looks;
      else delete all[agent];
      row.agent_profile_looks = Object.keys(all).length > 0 ? all : undefined;
    }),
    setConversationCodexProfile: action(function (this: any, id: string, profile: string | null, model?: string | null, prior?: { model?: string }) {
      paintAgentProfile(this, "codex", id, profile, model, prior);
    }),
    setConversationOpencodeProfile: action(function (this: any, id: string, profile: string | null, model?: string | null, prior?: { model?: string }) {
      paintAgentProfile(this, "opencode", id, profile, model, prior);
    }),
  };
}
