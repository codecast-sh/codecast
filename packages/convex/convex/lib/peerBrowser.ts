/**
 * Server-side logic for cross-device peer browser links (`peer_browser_link`)
 * and relayed browser verbs (`peer_browser_exec`).
 *
 * Kept separate from `cloud.ts` so `cloud.ts` stays within the max-lines
 * ratchet while exposing the same public `api.cloud.*` mutation names.
 */

import type { Id } from "../_generated/dataModel";
import { verifyApiToken } from "../apiTokens";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { normalizePeerTailnet } from "@codecast/shared/contracts/peerTransport";
import {
  PEER_BROWSER_EXEC_TTL_MS,
  pickPeerBrowserDevice,
  validatePeerBrowserArgv,
} from "@codecast/shared/contracts/peerBrowser";

const PEER_BROWSER_EXEC_PENDING_CAP = 6;
const PEER_BROWSER_WINDOW_MS = 5 * 60 * 1000;

/** Every device_id of this user that lives on a registered team machine. */
export async function teamMachineDeviceIds(ctx: { db: any }, userId: Id<"users">): Promise<Set<string>> {
  const ids = new Set<string>();
  const teams = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId)).collect();
  for (const t of teams) {
    const hosts = await ctx.db.query("team_hosts").withIndex("by_team", (q: any) => q.eq("team_id", t.team_id)).collect();
    for (const host of hosts) {
      if (host.admin_user_id === userId && host.admin_device_id) ids.add(host.admin_device_id);
      const members = await ctx.db.query("team_host_members").withIndex("by_host", (q: any) => q.eq("host_id", host._id)).collect();
      for (const m of members) {
        if (m.user_id === userId && m.device_id) ids.add(m.device_id);
      }
    }
  }
  return ids;
}

/**
 * Authenticate a peer-browser request from a machine.
 *
 * A device-bound API token may ONLY act for the machine it is bound to
 * (`caller.boundDeviceId === device_id`). This prevents a compromised shared
 * team host from spoofing the user's single-owner cloud host's `device_id` to
 * bypass the shared-host opt-in gate.
 */
async function authenticatePeerRequester(
  ctx: { db: any },
  apiToken: string | undefined,
  deviceId: string,
  fallbackUserId: (ctx: { db: any }, apiToken?: string) => Promise<Id<"users"> | null>,
): Promise<Id<"users">> {
  if (apiToken) {
    const result = await verifyApiToken(ctx as any, apiToken);
    if (!result) throw new Error("Authentication required");
    const row = await ctx.db.get(result.tokenId);
    const boundDeviceId: string | undefined = row?.device_id ?? undefined;
    if (boundDeviceId && boundDeviceId !== deviceId) {
      throw new Error("This token is bound to a different machine");
    }
    return result.userId;
  }
  const userId = await fallbackUserId(ctx, apiToken);
  if (!userId) throw new Error("Authentication required");
  return userId;
}

export async function handleRequestPeerBrowserLink(
  ctx: { db: any },
  args: {
    api_token?: string;
    device_id: string;
    token_hash: string;
    tailnet: { ip: string; name: string };
    selector?: string;
    conversation_id?: Id<"conversations">;
  },
  fallbackUserId: (ctx: { db: any }, apiToken?: string) => Promise<Id<"users"> | null>,
) {
  const userId = await authenticatePeerRequester(ctx, args.api_token, args.device_id, fallbackUserId);
  if (!/^[0-9a-f]{64}$/.test(args.token_hash)) throw new Error("token_hash must be 64 hex characters");
  const tailnet = normalizePeerTailnet(args.tailnet);
  if (!tailnet) throw new Error("tailnet must be an IPv4 address and a node name");
  const requester = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
    .first();
  if (!requester) throw new Error(`device ${args.device_id.slice(0, 8)} is not one of your devices`);
  let conversationId = args.conversation_id;
  if (conversationId) {
    const conv = await ctx.db.get(conversationId);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
    if (conv.owner_device_id !== args.device_id) conversationId = undefined;
  }
  const now = Date.now();
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const teamDevices = await teamMachineDeviceIds(ctx, userId);
  // Fail-safe: only single-owner remote hosts (`is_remote === true` and not
  // on a team machine) are allowed automatically; every shared/peer host
  // requires explicit opt-in on the person's desktop.
  const requesterShared = requester.is_remote !== true || teamDevices.has(args.device_id);
  const candidates = devices.map((d: any) => ({ ...d, is_team_host: teamDevices.has(d.device_id) }));
  const picked = pickPeerBrowserDevice(candidates, now, {
    onlineWindowMs: DEVICE_ONLINE_MS,
    excludeDeviceId: args.device_id,
    requesterIsSharedHost: requesterShared,
    selector: args.selector,
    requesterTailnet: requester.tailnet ?? undefined,
    requireDirect: true,
  });
  if (!picked.ok) {
    return {
      ok: false as const,
      reason: picked.reason,
      ...(picked.offlineMatch ? { offline_match: picked.offlineMatch } : {}),
      ...(picked.needsApproval ? { needs_approval: picked.needsApproval } : {}),
    };
  }
  if (!picked.sameTailnet) {
    return {
      ok: false as const,
      reason: `${picked.device.label} is not on the same Tailscale user as this machine`,
      relay_available: true as const,
      device_id: picked.device.device_id,
      label: picked.device.label,
    };
  }
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "peer_browser_link" as const,
    args: JSON.stringify({
      requester_device_id: args.device_id,
      requester_shared: requesterShared,
      token_hash: args.token_hash,
      tailnet,
      ...(conversationId ? { conversation_id: conversationId } : {}),
    }),
    created_at: now,
    target_device_id: picked.device.device_id,
  });
  return { ok: true as const, command_id: commandId, device_id: picked.device.device_id, label: picked.device.label };
}

export async function handleRequestPeerBrowserExec(
  ctx: { db: any },
  args: {
    api_token?: string;
    device_id: string;
    argv: string[];
    selector?: string;
    conversation_id?: Id<"conversations">;
    session_key?: string;
  },
  fallbackUserId: (ctx: { db: any }, apiToken?: string) => Promise<Id<"users"> | null>,
) {
  const userId = await authenticatePeerRequester(ctx, args.api_token, args.device_id, fallbackUserId);
  const valid = validatePeerBrowserArgv(args.argv);
  if (!valid.ok) throw new Error(valid.reason);
  const requester = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
    .first();
  if (!requester) throw new Error(`device ${args.device_id.slice(0, 8)} is not one of your devices`);
  let conversationId = args.conversation_id;
  if (conversationId) {
    const conv = await ctx.db.get(conversationId);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
    if (conv.owner_device_id !== args.device_id) conversationId = undefined;
  }
  const now = Date.now();
  const unanswered = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
    .filter((q: any) => q.and(q.eq(q.field("command"), "peer_browser_exec"), q.gt(q.field("created_at"), now - PEER_BROWSER_WINDOW_MS)))
    .take(PEER_BROWSER_EXEC_PENDING_CAP);
  if (unanswered.length >= PEER_BROWSER_EXEC_PENDING_CAP) {
    throw new Error(`${PEER_BROWSER_EXEC_PENDING_CAP} peer browser commands are already in flight — wait for them to finish and retry`);
  }
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const teamDevices = await teamMachineDeviceIds(ctx, userId);
  const requesterShared = requester.is_remote !== true || teamDevices.has(args.device_id);
  const candidates = devices.map((d: any) => ({ ...d, is_team_host: teamDevices.has(d.device_id) }));
  const picked = pickPeerBrowserDevice(candidates, now, {
    onlineWindowMs: DEVICE_ONLINE_MS,
    excludeDeviceId: args.device_id,
    requesterIsSharedHost: requesterShared,
    selector: args.selector,
    requesterTailnet: requester.tailnet ?? undefined,
  });
  if (!picked.ok) {
    return {
      ok: false as const,
      reason: picked.reason,
      ...(picked.offlineMatch ? { offline_match: picked.offlineMatch } : {}),
      ...(picked.needsApproval ? { needs_approval: picked.needsApproval } : {}),
    };
  }
  const sessionKey = typeof args.session_key === "string" && /^[A-Za-z0-9:_-]{1,128}$/.test(args.session_key) ? args.session_key : undefined;
  const expiresAt = now + PEER_BROWSER_EXEC_TTL_MS;
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "peer_browser_exec" as const,
    args: JSON.stringify({
      requester_device_id: args.device_id,
      requester_shared: requesterShared,
      argv: args.argv,
      expires_at: expiresAt,
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(sessionKey ? { session_key: sessionKey } : {}),
    }),
    created_at: now,
    target_device_id: picked.device.device_id,
  });
  return { ok: true as const, command_id: commandId, device_id: picked.device.device_id, label: picked.device.label, expires_at: expiresAt };
}

export async function handleCancelPeerBrowserExec(
  ctx: { db: any },
  args: { api_token?: string; command_id: Id<"daemon_commands"> },
  fallbackUserId: (ctx: { db: any }, apiToken?: string) => Promise<Id<"users"> | null>,
) {
  const userId = await fallbackUserId(ctx, args.api_token);
  if (!userId) throw new Error("Authentication required");
  const cmd = await ctx.db.get(args.command_id);
  if (!cmd || cmd.user_id.toString() !== userId.toString() || cmd.command !== "peer_browser_exec") {
    return { cancelled: false as const };
  }
  if (cmd.executed_at !== undefined) return { cancelled: false as const };
  const claimed = cmd.claimed_device !== undefined;
  await ctx.db.patch(cmd._id, {
    executed_at: Date.now(),
    error: "cancelled_by_requester",
  });
  return { cancelled: true as const, already_claimed: claimed };
}
