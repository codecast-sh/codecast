import type { Doc } from "../_generated/dataModel";
import { isRecoveryContinueClientId } from "@codecast/shared/contracts";

/**
 * Whether a send that would set a stopped session going again goes nowhere, because the session was killed. A machine
 * sends a switch's continues when it has room, up to hours later, and any queued message reopens a killed session. So
 * this is asked as each send arrives, and every installed cast obeys it. A person's revive press (acct-revive-*) names
 * a stopped session too, so one sent on after a kill goes nowhere either.
 */
export function refusesResume(conv: Pick<Doc<"conversations">, "inbox_killed_at">, clientId: string | null | undefined): boolean {
  return !!conv.inbox_killed_at && (isRecoveryContinueClientId(clientId) || !!clientId?.startsWith("acct-revive-"));
}
