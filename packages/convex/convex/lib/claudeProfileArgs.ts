import { localAgentTypeOf } from "@codecast/shared/contracts";
import type { Doc, Id } from "../_generated/dataModel";

/**
 * What a resume_session carries of the conversation's Claude provider profile:
 * the profile id, or an explicit null when it has none, with the provider's
 * model id. A daemon records it as the server's answer (like a start_session's),
 * so a machine that last heard "none" (or another profile) cannot resume the
 * session on the wrong account after the session moved or was reconfigured on
 * another machine. Nothing for a non-Claude session. A leaf, for every writer
 * of a resume to spread. It takes the whole row, never a Pick of it: an absent
 * field reads as "none", so a partial row would tell the daemon the profile is gone.
 * Only the owner's own daemon is told: the profile is the owner's machine-local
 * setup (getProjectInfo and the team projection give it to the owner alone), so
 * a resume that runs on another user's daemon carries nothing, and that daemon
 * reads no profile, as it would without a carry. `runnerId` is the user whose
 * daemon the command is queued for.
 */
export function claudeProfileResumeArgs(conv: Doc<"conversations">, runnerId: Id<"users">): { claude_profile?: string | null; claude_profile_model?: string } {
  if (conv.user_id !== runnerId) return {};
  let agent: string | undefined;
  try {
    agent = localAgentTypeOf(conv.agent_type as any);
  } catch {
    return {};
  }
  if (agent !== "claude") return {};
  return {
    claude_profile: conv.claude_profile ?? null,
    ...(conv.claude_profile && conv.claude_profile_model ? { claude_profile_model: conv.claude_profile_model } : {}),
  };
}
