// Claude provider profiles on the client: what a person called, drew and
// colored each profile on a machine (the roster row's `claude_profile_looks`,
// whose server home is the device row), and which profile a blank session is
// set to start under (the session row's `claude_profile`, with the model id
// chosen from that profile's own list). The profile and its models are reported
// by the machine and never edited here.
//
// setClaudeProfileLook rides `dispatch` to the side effect of the same name
// (convex claudeProfileLooks.ts), with the same rules as shared
// applyClaudeProfileLookChange. setConversationClaudeProfile is a local stamp
// on a blank stub: createSessionFromStub folds it into the create. A session
// that already exists is painted by its reconfigureSession (convCommand), so a
// refusal takes the pick back with the command.
//
// Spread into the store (inboxStore), so it gains these without a line of its own.
import { applyClaudeProfileLookChange, type ClaudeProfileLookChange } from "@codecast/shared/contracts/claudeProfileLook";
import { action } from "./mutativeMiddleware";

export interface ClaudeProfileSliceActions {
  setClaudeProfileLook: (deviceId: string, profileId: string, change: ClaudeProfileLookChange) => void;
  /** Blank session: the profile it starts under (null = the default account) and
   *  the profile's model id (null = the profile's own default). `prior` puts a
   *  refused pick back: the row's own `model` as it was before the pick. */
  setConversationClaudeProfile: (id: string, profile: string | null, model?: string | null, prior?: { model?: string }) => void;
}

/** A session row's profile, as reconfigureSession's claude_profile writes it (convex claudeProfileReconfigure). */
export function paintClaudeProfile(draft: any, id: string, profile: string | null, model?: string | null, prior?: { model?: string }): void {
  for (const row of [draft.sessions[id], draft.conversations[id]] as any[]) {
    if (!row) continue;
    row.claude_profile = profile ?? undefined;
    row.claude_profile_model = profile && model ? model : undefined;
    // The server stamps the provider's id as the row's model too; with no profile the launch model starts over.
    row.model = prior ? prior.model : profile && model ? model : undefined;
  }
}

export function createClaudeProfileSlice() {
  return {
    setClaudeProfileLook: action(function (this: any, deviceId: string, profileId: string, change: ClaudeProfileLookChange) {
      const row = this.machineRoster.find((d: any) => d.device_id === deviceId);
      if (!row) return;
      const looks = { ...(row.claude_profile_looks ?? {}) };
      const next = applyClaudeProfileLookChange(looks[profileId], change);
      if (next) looks[profileId] = next;
      else delete looks[profileId];
      row.claude_profile_looks = Object.keys(looks).length > 0 ? looks : undefined;
    }),
    setConversationClaudeProfile: action(function (this: any, id: string, profile: string | null, model?: string | null, prior?: { model?: string }) {
      paintClaudeProfile(this, id, profile, model, prior);
    }),
  };
}
