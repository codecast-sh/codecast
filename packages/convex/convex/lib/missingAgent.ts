import { agentDisplayName, deviceDisplayName, lacksAgent } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";
import { ownDevice } from "./ownDevice";

/** Refuse a start whose machine reports that it lacks the agent (devices.agent_clis). Asked after the session is
 *  routed, so it judges the machine that would run it; the throw rolls the new rows back. */
export async function refuseMissingAgent(ctx: { db: any }, userId: Id<"users">, conversationId: Id<"conversations">, targetDeviceId?: string | null): Promise<void> {
  const row = await ctx.db.get(conversationId);
  const deviceId = row?.owner_device_id ?? targetDeviceId;
  const device = deviceId ? await ownDevice(ctx, userId, deviceId) : null;
  if (!device || !lacksAgent(device, row.agent_type)) return;
  throw new Error(`Not started: ${agentDisplayName(row.agent_type)} isn't installed on ${deviceDisplayName(device)}. Pick another agent or machine`);
}
