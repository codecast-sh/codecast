// Every agent's profile stamp for a pending message, in one call, so the delivery query
// (pendingMessages.ts, held to its line pin) names one helper however many agents have profiles.

import { codexProfileStamp, sameCodexProfileStamp } from "./pendingCodexProfile";
import { opencodeProfileStamp, sameOpencodeProfileStamp } from "./pendingOpencodeProfile";

type Stampable = { user_id?: unknown; agent_type?: string; codex_profile?: string; codex_profile_model?: string; opencode_profile?: string; opencode_profile_model?: string };

/** The stamps of the conversation `conversation`, for the daemon of `daemonUserId` (its runner's, or none). */
export const profileStamps = (conversation: Stampable, daemonUserId: unknown) => ({
  ...codexProfileStamp(conversation, daemonUserId),
  ...opencodeProfileStamp(conversation, daemonUserId),
});

/** The stamps a row of the same conversation already carries, for the older row stamped from it. */
export const sameProfileStamps = (row: Parameters<typeof sameCodexProfileStamp>[0] & Parameters<typeof sameOpencodeProfileStamp>[0]) => ({
  ...sameCodexProfileStamp(row),
  ...sameOpencodeProfileStamp(row),
});
