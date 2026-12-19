import type { Id } from "./_generated/dataModel";
import { MAX_CLAUDE_PROVIDER_PROFILES, isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import { applyClaudeProfileLookChange, type ClaudeProfileLookChange } from "@codecast/shared/contracts/claudeProfileLook";
import { agentProfileInventory, isAgentProfileAgent, isAgentProfileId, maxAgentProfiles, type AgentProfileLooks } from "@codecast/shared/contracts/agentProfile";
import { ownDevice } from "./lib/startQueue";

// The name, icon and color a person gave a Claude provider profile on one of
// their machines (Settings > Devices, and the new-session picker that draws
// them). It lives on the device row beside the profile report but is written
// only here: the daemon's report never carries it, so a heartbeat can't undo it.
// The web paints the roster row through its setClaudeProfileLook store action
// and this runs as that action's dispatch side effect.

/** Applies one change to the look of profile `profileId` on the caller's own
 *  device. The id is validated against the contract's charset, and an entry
 *  is kept only for an id the machine reports, and every entry for a profile it
 *  no longer reports is dropped on the way, so the record can't grow past the
 *  profiles a machine has. Throws on an
 *  unknown device, a bad id, an unknown icon or color. A look that ends up
 *  empty removes its entry. */
export async function performSetClaudeProfileLook(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string,
  profileId: string,
  change: ClaudeProfileLookChange,
): Promise<void> {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  if (typeof profileId !== "string" || !isClaudeProviderProfileId(profileId)) throw new Error("Unknown Claude provider profile");
  const reportedIds = new Set<string>((device.claude_profiles?.profiles ?? []).map((p: { id: string }) => p.id));
  if (!reportedIds.has(profileId)) throw new Error(`This machine has no Claude provider profile "${profileId}"`);
  // A look for a profile the machine stopped reporting is dead weight the
  // settings list can't show, so it goes before this change and the cap count.
  const looks: Record<string, unknown> = {};
  for (const [id, look] of Object.entries(device.claude_profile_looks ?? {})) if (reportedIds.has(id)) looks[id] = look;
  const next = applyClaudeProfileLookChange(Object.prototype.hasOwnProperty.call(looks, profileId) ? (looks[profileId] as any) : undefined, {
    name: change?.name,
    icon: change?.icon,
    color: change?.color,
  });
  if (next) looks[profileId] = next;
  else delete looks[profileId];
  if (Object.keys(looks).length > MAX_CLAUDE_PROVIDER_PROFILES) throw new Error("Too many Claude provider profiles");
  await ctx.db.patch(device._id, { claude_profile_looks: Object.keys(looks).length > 0 ? looks : undefined });
}

/** performSetClaudeProfileLook for an agent after Claude (Codex): the looks sit
 *  in one field keyed by agent then profile id, and an entry is kept only for an
 *  id that agent's daemon reports on this machine. Stale entries of the agent go
 *  on the way, the other agents' looks are left as they are, and a look that ends
 *  up empty removes its entry (and an agent with none its key). */
export async function performSetAgentProfileLook(
  ctx: { db: any },
  userId: Id<"users">,
  deviceId: string,
  agent: string,
  profileId: string,
  change: ClaudeProfileLookChange,
): Promise<void> {
  const device = await ownDevice(ctx, userId, deviceId);
  if (!device) throw new Error("Unknown device");
  if (!isAgentProfileAgent(agent)) throw new Error("Unknown agent");
  if (!isAgentProfileId(agent, profileId)) throw new Error(`Unknown ${agent} profile`);
  const reportedIds = new Set<string>((agentProfileInventory(device, agent)?.profiles ?? []).map((p: { id: string }) => p.id));
  if (!reportedIds.has(profileId)) throw new Error(`This machine has no ${agent} profile "${profileId}"`);
  const stored = (device.agent_profile_looks ?? {}) as AgentProfileLooks;
  const looks: Record<string, any> = {};
  for (const [id, look] of Object.entries(stored[agent] ?? {})) if (reportedIds.has(id)) looks[id] = look;
  const next = applyClaudeProfileLookChange(Object.prototype.hasOwnProperty.call(looks, profileId) ? looks[profileId] : undefined, {
    name: change?.name,
    icon: change?.icon,
    color: change?.color,
  });
  if (next) looks[profileId] = next;
  else delete looks[profileId];
  // A backstop: the looks are already limited to ids the machine reported, and a report holds at most this many.
  if (Object.keys(looks).length > maxAgentProfiles(agent)) throw new Error(`Too many ${agent} profiles`);
  const all: AgentProfileLooks = { ...stored };
  if (Object.keys(looks).length > 0) all[agent] = looks;
  else delete all[agent];
  await ctx.db.patch(device._id, { agent_profile_looks: Object.keys(all).length > 0 ? all : undefined });
}
