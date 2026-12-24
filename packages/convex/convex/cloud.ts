/**
 * Sessions on the cloud host: placement, wake requests, and the web's handoff
 * to a local daemon.
 *
 * A cloud session is an ordinary session whose owner device is the remote
 * Linux box and whose project path is an isolated worktree on that box. The
 * laptop prepares the host over SSH (wake, refresh the checkout, copy the
 * manifest's secret files, `cast ws acquire` there) and then places the row
 * here; from that point every existing rail — start_session routing, pending
 * message delivery, resume on wake — treats it like any other device.
 */

import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import { action, internalQuery, mutation, query } from "./functions";
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { policyWorkspaceOf, requireTeamPolicyAllows } from "./lib/teamPolicyGuard";
import { internal } from "./_generated/api";
import { grantsContentsWrite, installationForRepo } from "./githubApp";
import { getInstallationToken } from "./lib/githubAppToken";
import { Id } from "./_generated/dataModel";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { enqueueStartSession } from "./lib/startQueue";
import { enqueuePendingMessage } from "./pendingMessages";
import { releasePreviousOwner } from "./sessionRelease";
import { requireClaudeProfileOn } from "./sessionLaunch";
import { checkoutInUseMessage, CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES, CLOUD_HOST_ACTIONS, isCloudHostSize, CLOUD_LEAVE_OUT_MAX, CLOUD_PLACEMENT_LINE_CHARS, CLOUD_PLACEMENT_LINES_MAX, CLOUD_PLACEMENT_STEPS, fromConvexAgentType, isHttpOrigin, LOCAL_MIRROR_MODES, LOCAL_MIRROR_STATUSES, mirrorLaptops, parseOwnerRepo, type CloudHostAction, type CloudWorkspaceMode, type LocalMirrorMode, type MirrorResolve } from "@codecast/shared/contracts";
import { resolveConversationRefRanked } from "./conversationSessionLookup";
import { cloudHostReportValidator, cloudPlacementProgressValidator, hostReadinessValidator, localMirrorFields } from "./lib/cloudHostValidators";
import { cloudSeedArg, cloudWorkspaceValidator, findSharedCheckoutOccupant } from "./cloudPlacement";
import { githubAccessAdvice, githubAccessGap, githubTokenFor } from "@codecast/shared/contracts/githubScopes";
import { PEER_BROWSER_EXEC_TTL_MS, pickPeerBrowserDevice, validatePeerBrowserArgv } from "@codecast/shared/contracts/peerBrowser";
import { normalizePeerTailnet } from "@codecast/shared/contracts/peerTransport";

// The park/prepare logic moved to cloudPlacement.ts (a leaf every creator can
// import); re-exported here for older importers.
export { enqueueCloudSpawn } from "./cloudPlacement";

// The occupancy lookup, the mode validator and the seed validators live in
// cloudPlacement.ts (the leaf devices.ts / conversations.ts / dispatch.ts /
// spawn.ts import); this module re-exports them beside the mutations that
// use them.
export { cloudSeedArg, cloudStartFromArg, cloudWorkspaceValidator, findSharedCheckoutOccupant } from "./cloudPlacement";

async function getAuthenticatedUserId(ctx: { db: any }, apiToken?: string): Promise<Id<"users"> | null> {
  const sessionUserId = await getAuthUserId(ctx as any);
  if (sessionUserId) return sessionUserId;
  if (apiToken) {
    const result = await verifyApiToken(ctx, apiToken);
    if (result) return result.userId;
  }
  return null;
}

/**
 * Place a conversation on the cloud host: the worktree the laptop just
 * acquired there becomes its project path, the host's device its owner, and
 * (for a spawn) the ordinary start_session is routed at that device. Forks
 * and web rows that already carry their first messages pass start=false /
 * true respectively; the seed prompt of a CLI spawn rides `prompt` so it is
 * enqueued only once the row can actually receive it.
 */
export const placeConversation = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    device_id: v.string(),
    project_path: v.string(),
    git_root: v.optional(v.string()),
    worktree_name: v.optional(v.string()),
    worktree_branch: v.optional(v.string()),
    worktree_path: v.optional(v.string()),
    start: v.boolean(),
    prompt: v.optional(v.string()),
    model: v.optional(v.string()),
    effort: v.optional(v.string()),
    cc_account: v.optional(v.string()),
    // The token the park stamped (placementTarget.cloud_placement_token). When
    // given, placement is fenced: a row no longer pending, or re-parked since
    // (different token), is refused with placed:false so a late child cannot
    // drag a re-pointed row back. Absent = the unfenced placement older
    // laptops perform.
    expect_token: v.optional(v.string()),
    // Where the session runs on the host. Absent: the row's own stamp, else
    // isolated when a worktree is named. A SHARED placement must follow a
    // claim (claimSharedCheckout) on the same path and is re-checked here
    // against every other alive row (exclude-self), so a placement that lost
    // the race is refused before the start is queued.
    cloud_workspace: v.optional(cloudWorkspaceValidator),
    // What the worktree started from (the laptop checkout's branch/HEAD/dirty
    // state, or origin/main with the reason for an automatic downgrade).
    // Stamped as cloud_seed with the placement time; absent from old CLIs.
    seed: v.optional(cloudSeedArg),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!device) throw new Error(`Unknown device ${args.device_id}`);
    await requireTeamPolicyAllows(ctx, { workspace: policyWorkspaceOf("conversations", conv), apiToken: args.api_token }, "cloud_hosts_disabled");
    requireClaudeProfileOn(conv, device);

    const fence = placementFence(conv, args.expect_token);
    if (fence) return { placed: false as const, reason: fence, command_id: null, owner_device_id: conv.owner_device_id ?? null };
    const priorOwner: string | undefined = conv.owner_device_id;
    const mode: CloudWorkspaceMode | undefined = args.cloud_workspace
      ?? (conv.cloud_workspace as CloudWorkspaceMode | undefined)
      ?? (args.worktree_name ? "isolated" : undefined);
    if (mode === "shared") {
      if (conv.cloud_checkout_path !== args.project_path) {
        throw new Error(`place after claimSharedCheckout: the row claimed ${conv.cloud_checkout_path ?? "no checkout"}, not ${args.project_path}`);
      }
      const occupant = await findSharedCheckoutOccupant(ctx, userId, args.device_id, { projectPath: args.project_path, excludeId: args.conversation_id.toString() });
      if (occupant) throw new Error(checkoutInUseMessage(args.project_path, occupant));
    }

    await ctx.db.patch(args.conversation_id, {
      owner_device_id: args.device_id,
      project_path: args.project_path,
      git_root: args.git_root ?? args.project_path,
      ...(args.worktree_name ? { worktree_name: args.worktree_name } : {}),
      ...(args.worktree_branch ? { worktree_branch: args.worktree_branch } : {}),
      ...(args.worktree_path ? { worktree_path: args.worktree_path, worktree_status: "active" as const } : {}),
      ...(mode ? { cloud_workspace: mode } : {}),
      // Only a shared row holds the checkout; an isolated placement after a
      // failed shared attempt must not keep attributing the root to itself.
      ...(mode && mode !== "shared" ? { cloud_checkout_path: undefined } : {}),
      ...(args.seed ? { cloud_seed: { ...args.seed, at: Date.now() } } : {}),
      cloud_placement: undefined,
      cloud_placement_token: undefined,
      cloud_placement_failed_at: undefined,
      cloud_context_too_large: undefined,
      cloud_placement_progress: undefined,
      session_error: undefined,
      updated_at: Date.now(),
    });
    // The row was owned by another machine before the park (a laptop-owned
    // eager row toggled to the cloud): tell it to tear its copy down.
    if (priorOwner && priorOwner !== args.device_id) {
      await releasePreviousOwner(ctx, {
        queueUserId: userId,
        conversationId: args.conversation_id,
        sessionId: conv.session_id,
        priorDeviceId: priorOwner,
        newDeviceId: args.device_id,
      });
    }

    let commandId: Id<"daemon_commands"> | null = null;
    if (args.start) {
      commandId = await enqueueStartSession(ctx, userId, {
        conversationId: args.conversation_id,
        agentType: fromConvexAgentType(conv.agent_type),
        projectPath: args.project_path,
        gitRoot: args.git_root ?? args.project_path,
        sessionId: conv.session_id,
        model: args.model,
        effort: args.effort,
        ccAccount: args.cc_account,
        targetDeviceId: args.device_id,
      });
    }
    const prompt = (args.prompt ?? "").trim();
    if (prompt) {
      const placed = await ctx.db.get(args.conversation_id);
      await enqueuePendingMessage(ctx, placed, userId, { content: prompt });
    }
    return { placed: true as const, command_id: commandId, owner_device_id: args.device_id };
  },
});

/**
 * Claim the host's main checkout for a parked row BEFORE the laptop touches
 * it. `cast cloud start --workspace shared` runs this right after the wake and
 * before any ssh mutation: two racing shared placements cannot both move the
 * root's HEAD, because the loser is refused here with the winner's short id.
 * Fenced like placeConversation (expect_token): a superseded child never gets
 * to claim. Re-claiming the same row (a retry after a failed preparation)
 * is allowed and clears its session_error.
 */
export const claimSharedCheckout = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    device_id: v.string(),
    /** The host's main checkout (the occupancy key). */
    project_path: v.string(),
    expect_token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
    const device = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!device) throw new Error(`Unknown device ${args.device_id}`);
    if (conv.cloud_placement !== "pending") return { claimed: false as const, reason: "not_pending" as const };
    const fence = placementFence(conv, args.expect_token);
    if (fence) return { claimed: false as const, reason: fence };
    const occupant = await findSharedCheckoutOccupant(ctx, userId, args.device_id, { projectPath: args.project_path, excludeId: args.conversation_id.toString() });
    if (occupant) throw new Error(checkoutInUseMessage(args.project_path, occupant));
    requireClaudeProfileOn(conv, device);
    await ctx.db.patch(args.conversation_id, {
      cloud_workspace: "shared" as const,
      cloud_checkout_path: args.project_path,
      owner_device_id: args.device_id,
      session_error: undefined,
      updated_at: Date.now(),
    });
    return { claimed: true as const };
  },
});

/**
 * Why a fenced placement must be refused, or null to proceed. Pure, so the
 * park→un-park→park race is testable: two children both see "pending", but
 * only the one holding the CURRENT token may place.
 */
export function placementFence(
  conv: { cloud_placement?: string | null; cloud_placement_token?: string | null },
  expectToken: string | undefined,
): "not_pending" | "superseded" | null {
  if (expectToken === undefined) return null;
  if (conv.cloud_placement !== "pending") return "not_pending";
  if (conv.cloud_placement_token !== expectToken) return "superseded";
  return null;
}

/**
 * The laptop's `cast cloud start` for a park failed: record it on the row.
 *
 * Fenced by the park's token, exactly like placeConversation. A child that
 * lost the race — the row was re-parked, re-pointed at a laptop, or another
 * laptop already placed it — reports a failure about a park that is over, and
 * that report must not show on the card or count against the new park. It is
 * ignored, not applied.
 *
 * The stamp is what stops the retry loop: a failed park is not re-issued by
 * the heartbeat when a laptop comes online (reissueStrandedCloudSpawns), so a
 * host that cannot be prepared is woken once, not once per laptop wake.
 */
export const reportPlacementFailure = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    /** The park token the child read from its command args. */
    placement_token: v.optional(v.string()),
    error: v.string(),
    /** The child's context_too_large line: what would have to stay behind. */
    context_too_large: v.optional(v.object({
      total_bytes: v.number(),
      cap_bytes: v.number(),
      files: v.array(v.object({ path: v.string(), bytes: v.number() })),
    })),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) return { recorded: false as const, reason: "not_yours" };
    const fence = placementFence(conv, args.placement_token);
    if (fence) return { recorded: false as const, reason: fence };
    const progress = (conv as any).cloud_placement_progress;
    await ctx.db.patch(args.conversation_id, {
      session_error: args.error,
      cloud_placement_failed_at: Date.now(),
      ...(progress && progress.token === args.placement_token ? { cloud_placement_progress: { ...progress, failed_at: Date.now() } } : {}),
      cloud_context_too_large: args.context_too_large?.files.length ? { ...args.context_too_large, files: args.context_too_large.files.slice(0, CLOUD_LEAVE_OUT_MAX) } : undefined,
      updated_at: Date.now(),
    });
    return { recorded: true as const };
  },
});

/**
 * The laptop's `cast cloud start` child reports where the placement stands:
 * the host, the step, its last lines. Fenced like every placement write: a
 * child whose park was superseded writes nothing, and the record must carry
 * the park's own token.
 */
export const reportPlacementProgress = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    progress: cloudPlacementProgressValidator,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) return { recorded: false as const, reason: "not_yours" };
    const fence = placementFence(conv, args.progress.token);
    if (fence) return { recorded: false as const, reason: fence };
    const { lines, steps } = args.progress;
    await ctx.db.patch(args.conversation_id, {
      cloud_placement_progress: {
        ...args.progress,
        steps: steps.slice(-CLOUD_PLACEMENT_STEPS.length * 2),
        lines: lines.slice(-CLOUD_PLACEMENT_LINES_MAX).map((l) => l.slice(0, CLOUD_PLACEMENT_LINE_CHARS)),
      },
    });
    return { recorded: true as const };
  },
});

/**
 * What `cast cloud start <conversation>` (the daemon's child for a web
 * "run in the cloud") needs to know about the row it is placing.
 */
export const placementTarget = query({
  args: { api_token: v.optional(v.string()), conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) return null;
    return {
      project_path: conv.project_path ?? null,
      git_root: conv.git_root ?? null,
      agent_type: conv.agent_type ?? null,
      owner_device_id: conv.owner_device_id ?? null,
      cloud_placement: (conv as any).cloud_placement ?? null,
      cloud_placement_token: (conv as any).cloud_placement_token ?? null,
      cloud_workspace: (conv as any).cloud_workspace ?? null,
      cloud_checkout_path: (conv as any).cloud_checkout_path ?? null,
      cloud_start_from: (conv as any).cloud_start_from ?? null,
      git_remote_url: normalizeRemoteAddress(conv.git_remote_url ?? null),
      worktree_name: conv.worktree_name ?? null,
      model: conv.model ?? null,
      effort: (conv as any).effort ?? null,
      cc_account: (conv as any).cc_account ?? null,
    };
  },
});

/**
 * The sessions a device runs right now, for `cast hosts ls` and the laptop's
 * shared-checkout pre-flight (cloud/prepare.ts fetchRootOccupant): every
 * conversation the device owns that the user has not killed. Worktree names
 * and the workspace mode ride along so the host list can show what each
 * worktree — or the main checkout — is for.
 */
/** One roster row of cloud:hostSessions / hostSessionsPage. */
function hostSessionRow(c: any) {
  return {
    conversation_id: c._id,
    short_id: c.short_id ?? c._id.toString().slice(0, 7),
    title: c.title ?? null,
    status: c.status ?? null,
    work_state: c.work_state ?? null,
    project_path: c.project_path ?? null,
    worktree_name: c.worktree_name ?? null,
    worktree_branch: c.worktree_branch ?? null,
    cloud_workspace: c.cloud_workspace ?? null,
    cloud_placement: c.cloud_placement ?? null,
    cloud_checkout_path: c.cloud_checkout_path ?? null,
    // A boolean, never the text: the occupancy rule only asks whether a
    // pending shared row failed, and the message may quote paths.
    session_error: !!c.session_error,
    cloud_seed: c.cloud_seed
      ? { source: c.cloud_seed.source, base: c.cloud_seed.base, branch: c.cloud_seed.branch ?? null, dirty: c.cloud_seed.dirty ?? null, device_id: c.cloud_seed.device_id ?? null, reason: c.cloud_seed.reason ?? null }
      : null,
    updated_at: c.updated_at ?? null,
  };
}

const activeOnDevice = (ctx: any, userId: any, deviceId: string) =>
  ctx.db
    .query("conversations")
    .withIndex("by_owner_device_status", (q: any) => q.eq("user_id", userId).eq("owner_device_id", deviceId).eq("status", "active"));

/**
 * Every active row in one read: a device with a long history holds more
 * active rows than fit in the 64 MB a query may use. Kept for CLIs that
 * predate hostSessionsPage; current ones page through that instead.
 */
export const hostSessions = query({
  args: { api_token: v.optional(v.string()), device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const owned = await activeOnDevice(ctx, userId, args.device_id).collect();
    return owned
      .filter((c: any) => !c.inbox_killed_at)
      .map(hostSessionRow)
      .sort((a: any, b: any) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
  },
});

const HOST_SESSIONS_PAGE = 50;

/** The device's active rows a page at a time; the CLI walks it (cloud/hostSessions.ts). */
export const hostSessionsPage = query({
  args: { api_token: v.optional(v.string()), device_id: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return { rows: [], cursor: null, done: true };
    const page = await activeOnDevice(ctx, userId, args.device_id).paginate({ cursor: args.cursor ?? null, numItems: HOST_SESSIONS_PAGE });
    return {
      rows: page.page.filter((c: any) => !c.inbox_killed_at).map(hostSessionRow),
      cursor: page.continueCursor,
      done: page.isDone,
    };
  },
});

// ---------------------------------------------------------------------------
// Browser logins on the host: `cast browser sync <site>` from a cloud session
// ---------------------------------------------------------------------------

type CarrierDevice = { device_id: string; is_remote?: boolean; last_seen: number; label?: string };

/**
 * The laptop that carries a login into the host's browser: the most recently
 * seen ONLINE local device, or the one named by `via` — and then ONLY when it
 * is online and local (never a fallback). Pure, and deliberately separate
 * from enqueueCloudSpawn's preparer ladder: that one may park a row on an
 * offline laptop to be re-issued when it wakes, which for a cookie carry
 * would inject logins an hour after the host CLI gave up on them.
 */
export function pickOnlineLocalDevice(
  devices: CarrierDevice[],
  now: number,
  via?: string,
): { device_id: string; label: string | null } | null {
  const online = devices.filter((d) => !d.is_remote && now - d.last_seen < DEVICE_ONLINE_MS);
  const pick = via ? online.find((d) => d.device_id === via) : [...online].sort((a, b) => b.last_seen - a.last_seen)[0];
  return pick ? { device_id: pick.device_id, label: pick.label ?? null } : null;
}

/** Unanswered carry requests one user may have waiting at a time, counted over the window below. */
export const BROWSER_SYNC_PENDING_CAP = 5;
const BROWSER_SYNC_WINDOW_MS = 5 * 60 * 1000;

/**
 * A cloud session asks the owner's laptop to carry a browser login into the
 * host's Chrome. The row carries ids, a loopback port, an ORIGIN and a flag —
 * never a URL (its query can hold tokens) and never a cookie: the cookies
 * travel laptop -> host inside an SSH port forward (cloud/browserSync.ts).
 * Authorization is the host device: it must be an is_remote device of the
 * caller, so a teammate's laptop never sees the row and cannot place one.
 * Refused outright when no laptop is online — a carry is never parked.
 */
export const requestBrowserSync = mutation({
  args: {
    api_token: v.optional(v.string()),
    /** The cloud host's device id (the requester). */
    device_id: v.string(),
    /** The host Chrome's loopback CDP port. */
    cdp_port: v.number(),
    /** Exactly one of: the site origin, or `all` for the whole jar. */
    origin: v.optional(v.string()),
    all: v.optional(v.boolean()),
    /** Attribution only; must be the caller's row. Dropped (not refused) when it does not run on device_id. */
    conversation_id: v.optional(v.id("conversations")),
    /** Carry via this laptop instead of the most recently seen one. */
    via_device_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const host = await ctx.db
      .query("devices")
      .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
      .first();
    if (!host || host.is_remote !== true) throw new Error(`device ${args.device_id.slice(0, 8)} is not a cloud host of yours`);
    if (!Number.isInteger(args.cdp_port) || args.cdp_port < 1 || args.cdp_port > 65535) throw new Error(`cdp_port ${args.cdp_port} is not a port`);
    const origin = args.origin;
    if ((origin === undefined) === !args.all) throw new Error("name exactly one of: origin, all");
    if (origin !== undefined && !isHttpOrigin(origin)) throw new Error(`${origin} is not an http(s) origin (scheme + host only)`);
    // The id is attribution, never authorization (the host device is). A
    // conversation that moved off the host, or an id inherited from another
    // session's shell, must not block the carry: keep the ownership check and
    // drop the id when the row does not run on this host.
    let conversationId = args.conversation_id;
    if (conversationId) {
      const conv = await ctx.db.get(conversationId);
      if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("not your conversation");
      if (conv.owner_device_id !== args.device_id) conversationId = undefined;
    }
    const now = Date.now();
    // A cap on requests the laptop has not answered yet: every carry opens an
    // ssh forward, and a looping session on the host must not queue them.
    const unanswered = await ctx.db
      .query("daemon_commands")
      .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).eq("executed_at", undefined))
      .filter((q: any) => q.and(q.eq(q.field("command"), "cloud_browser_sync"), q.gt(q.field("created_at"), now - BROWSER_SYNC_WINDOW_MS)))
      .take(BROWSER_SYNC_PENDING_CAP);
    if (unanswered.length >= BROWSER_SYNC_PENDING_CAP) {
      throw new Error(`${BROWSER_SYNC_PENDING_CAP} browser sync requests are already waiting for your laptop — wait for them to finish and retry`);
    }
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
      .collect();
    const preparer = pickOnlineLocalDevice(devices, now, args.via_device_id);
    if (!preparer) {
      throw new Error(
        args.via_device_id
          ? `device ${args.via_device_id.slice(0, 8)} is not one of your online laptops`
          : "No online laptop can carry your logins — start the codecast daemon on your laptop (or wake it) and retry",
      );
    }
    const commandId = await ctx.db.insert("daemon_commands", {
      user_id: userId,
      command: "cloud_browser_sync" as const,
      args: JSON.stringify({
        host_device_id: args.device_id,
        cdp_port: args.cdp_port,
        origin: origin ?? null,
        all: !!args.all,
        ...(conversationId ? { conversation_id: conversationId } : {}),
      }),
      created_at: now,
      target_device_id: preparer.device_id,
    });
    return { command_id: commandId, device_id: preparer.device_id, label: preparer.label };
  },
});

const PEER_BROWSER_EXEC_PENDING_CAP = 8;
const PEER_BROWSER_WINDOW_MS = 5 * 60 * 1000;

/**
 * Ask one of the caller's online desktops (with a live Chrome extension) to
 * open a Tailscale-bound direct proxy to its bridge host. The raw token never
 * touches Convex — only its sha256 `token_hash`.
 */
export const requestPeerBrowserLink = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    token_hash: v.string(),
    tailnet: v.object({ ip: v.string(), name: v.string() }),
    selector: v.optional(v.string()),
    conversation_id: v.optional(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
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
  },
});

/**
 * Ask one of the caller's online desktops (with a live Chrome extension) to
 * run a strictly validated page-driving `cast browser` verb in its real Chrome
 * when neither an SSH laptop link nor a direct Tailscale link connects them
 * (e.g. an opted-in shared team Linux box reaching the member's Mac mini).
 */
export const requestPeerBrowserExec = mutation({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    argv: v.array(v.string()),
    selector: v.optional(v.string()),
    conversation_id: v.optional(v.id("conversations")),
    session_key: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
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
  },
});

/**
 * Cancel an unexecuted peer_browser_exec row when the requester stops waiting,
 * so a timed-out command cannot execute late on the desktop.
 */
export const cancelPeerBrowserExec = mutation({
  args: { api_token: v.optional(v.string()), command_id: v.id("daemon_commands") },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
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
  },
});

const OUTCOME_COMMANDS = new Set(["cloud_browser_sync", "cloud_live_sync", "peer_browser_link", "peer_browser_exec"]);

/**
 * The outcome of one browser-sync or peer-browser request, for the host CLI's
 * poll. The host authenticates with its api token (users.getCommandResult is
 * session only), and the query exposes only this feature's rows.
 */
export const commandOutcome = query({
  args: { api_token: v.optional(v.string()), command_id: v.id("daemon_commands") },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return null;
    const cmd = await ctx.db.get(args.command_id);
    if (!cmd || cmd.user_id.toString() !== userId.toString() || !OUTCOME_COMMANDS.has(cmd.command)) return null;
    return {
      executed_at: cmd.executed_at ?? null,
      result: cmd.result ?? null,
      error: cmd.error ?? null,
      claimed_device: cmd.claimed_device ?? null,
      target_device_id: cmd.target_device_id ?? null,
    };
  },
});

// ---------------------------------------------------------------------------
// Git push access from the host: a GitHub App installation token
// ---------------------------------------------------------------------------

/**
 * What the host's git credential helper prints, or why it cannot.
 *
 * A cloud host has no GitHub credential of its own until a human grants its
 * device key on GitHub. The codecast GitHub App is already installed on the
 * repositories these sessions work in, and an installation token pushes over
 * https, so the host can ask for one per fetch and per push instead. The
 * token is short lived (GitHub expires it within the hour), is scoped to the
 * installation's repositories, and is never stored on the host: `cast
 * git-credential` prints it to git on stdout and exits.
 */
export type HostGitCredential = {
  username: "x-access-token";
  password: string;
  expires_at: number;
  installation_id: number;
};

export type HostGitCredentialRefusal = { reason: string };

/**
 * The installation whose token lets `device_id` push `repository`, or the
 * reason it cannot have one.
 *
 * Two questions, both of them the caller's own: is this device a cloud host of
 * theirs (an is_remote device — a laptop has the human's own credentials and
 * needs none of this), and does a GitHub App installation THEY can reach cover
 * that repository. The second is githubApp.installationForRepo, the same rule
 * issue sync and the PR paths resolve through.
 *
 * That rule alone is wider than a push credential may be. A team's
 * installation covers every repository the team installed the app on, and any
 * member of that team reaches it here, including one who cannot push to the
 * repository on GitHub. So this answer carries `personal`: true when the
 * installation is the caller's OWN, and false when it is a team's. The action
 * mints on a personal installation at once, and on a team's only after GitHub
 * itself says this person may push (hostGitCredential).
 */
export async function hostGitInstallationFor(
  ctx: { db: any; auth?: any },
  userId: Id<"users">,
  args: { device_id: string; repository: string; host?: string },
): Promise<{ installation_id: number; account_login: string; personal: boolean; repository: string } | HostGitCredentialRefusal> {
  const device = await ctx.db
    .query("devices")
    .withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", args.device_id))
    .first();
  if (!device || (device.is_remote !== true && !(await isTeamMachineMemberDevice(ctx, userId, args.device_id)))) {
    return { reason: `device ${args.device_id.slice(0, 8)} is not a cloud host of yours` };
  }
  if (args.host !== undefined && args.host !== "github.com") {
    return { reason: `${args.host} is not github.com — the codecast app only holds GitHub credentials` };
  }
  const repository = parseOwnerRepo(args.repository);
  if (!repository) return { reason: `${args.repository} is not an owner/name repository` };
  const installation = await installationForRepo(ctx as any, { repository, user_id: userId });
  if (!installation) {
    return {
      reason:
        `the codecast GitHub App is not installed on ${repository} for you — install it on that repository ` +
        `from codecast settings, integrations, or grant this host's device key from settings, devices`,
    };
  }
  return {
    installation_id: installation.installation_id,
    account_login: installation.account_login,
    personal: !!installation.scope_user_id && String(installation.scope_user_id) === String(userId),
    repository,
  };
}

/**
 * A member's own user on a team machine (teamHosts.ts). Its daemon runs as a
 * peer, not a remote device, yet it is a box with no human GitHub login on it
 * just like a cloud host, so the App token is how it clones and pushes.
 */
/** Every device_id of this user that lives on a registered team machine. */
async function teamMachineDeviceIds(ctx: { db: any }, userId: Id<"users">): Promise<Set<string>> {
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

async function isTeamMachineMemberDevice(ctx: { db: any }, userId: Id<"users">, deviceId: string): Promise<boolean> {
  const teams = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId)).collect();
  for (const t of teams) {
    const hosts = await ctx.db.query("team_hosts").withIndex("by_team", (q: any) => q.eq("team_id", t.team_id)).collect();
    for (const host of hosts) {
      const members = await ctx.db.query("team_host_members").withIndex("by_host", (q: any) => q.eq("host_id", host._id)).collect();
      if (members.some((m: any) => m.user_id === userId && m.device_id === deviceId && m.status === "ready")) return true;
    }
  }
  return false;
}

/** The wire spelling of the rule above; the action below is its only caller. */
export const hostGitInstallation = internalQuery({
  args: {
    api_token: v.optional(v.string()),
    device_id: v.string(),
    repository: v.string(),
    host: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<HostGitInstallationAnswer | HostGitCredentialRefusal> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const resolved = await hostGitInstallationFor(ctx, userId, args);
    if ("reason" in resolved) return resolved;
    // The caller's own GitHub credential, so the action can ask GitHub whether
    // this person may push. Internal only: it never leaves the server.
    const user = await ctx.db.get(userId);
    return {
      ...resolved,
      viewer_user_id: userId,
      viewer_github_token: githubTokenFor(user, "repo"),
      viewer_github_gap: githubAccessGap(user, "repo"),
      viewer_github_login: user?.github_username ?? null,
    };
  },
});

export type HostGitInstallationAnswer = {
  installation_id: number;
  account_login: string;
  personal: boolean;
  repository: string;
  viewer_user_id: Id<"users">;
  viewer_github_token: string | null;
  /** Why there is no token: not linked, or linked without repo access. Null when there is one. */
  viewer_github_gap?: "link" | "connect" | null;
  viewer_github_login: string | null;
};

/**
 * Does GitHub say the owner of `token` may push to `repository`? One repository
 * read with the person's own OAuth token answers it: `permissions.push` is
 * what GitHub grants THEM, whatever the installation covers. "expired" when
 * GitHub refuses the token itself (401: revoked, or replaced by a newer sign-in),
 * null when the question could not be asked (no token, GitHub unreachable).
 * The caller treats both as a refusal.
 */
export async function viewerCanPush(
  repository: string,
  token: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | "expired" | null> {
  if (!token) return null;
  try {
    const r = await fetchImpl(`https://api.github.com/repos/${repository}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (r.status === 401) return "expired";
    if (!r.ok) return r.status === 403 || r.status === 404 ? false : null;
    const body: any = await r.json();
    return body?.permissions?.push === true;
  } catch {
    return null;
  }
}

/**
 * The credential `cast git-credential` prints on the host: the username and
 * password of a GitHub App installation token for one repository.
 *
 * The token is minted through getInstallationToken, which is the one
 * mint path and holds the shared cache (github_installation_tokens), so a host
 * fetching every minute costs GitHub one token an hour. It is minted for the
 * ONE repository git asked about and for push access only, so what leaks if
 * the host is compromised is a push to that repository, not to every
 * repository the installation covers. It is returned and never logged:
 * nothing here prints it, and the CLI writes it only to git's stdin protocol.
 *
 * What this does NOT narrow: anyone holding the caller's api_token can ask for
 * any repository the caller's OWN installations cover, one repository at a
 * time. A team's installation is wider than one person's access, so before
 * minting from one this asks GitHub, with the person's own OAuth credential,
 * whether they may push to that repository (viewerCanPush).
 *
 * A refusal is an answer, not an error — the helper exits quietly and git
 * falls through to its next credential helper (the device key over ssh, or the
 * laptop's agent bridge).
 */
export const hostGitCredential = action({
  args: {
    api_token: v.optional(v.string()),
    /** The cloud host's device id (the requester). */
    device_id: v.string(),
    /** `owner/name` of the repository git is authenticating for. */
    repository: v.string(),
    /** The git host; only github.com has an installation to mint from. */
    host: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<HostGitCredential | HostGitCredentialRefusal> => {
    const resolved: HostGitInstallationAnswer | HostGitCredentialRefusal =
      await ctx.runQuery(internal.cloud.hostGitInstallation, {
        ...(args.api_token ? { api_token: args.api_token } : {}),
        device_id: args.device_id,
        repository: args.repository,
        ...(args.host ? { host: args.host } : {}),
      });
    if ("reason" in resolved) return resolved;
    // A team's installation covers repositories this person may not be able to
    // push to on GitHub, so GitHub decides, with their own credential. Their
    // own installation needs no second opinion: it is their access already.
    if (!resolved.personal) {
      const allowed = await viewerCanPush(resolved.repository, resolved.viewer_github_token);
      // GitHub refused the token itself: forget it, so Settings > Accounts offers "Allow repo access" at once.
      if (allowed === "expired" && resolved.viewer_github_token) {
        await ctx.runMutation(internal.githubApi.forgetRevokedGithubToken, { user_id: resolved.viewer_user_id, token: resolved.viewer_github_token });
      }
      if (allowed !== true) {
        const who = resolved.viewer_github_login ? ` (${resolved.viewer_github_login})` : "";
        return {
          reason: allowed === false
            ? `your GitHub account${who} cannot push to ${resolved.repository}, so the ${resolved.account_login} installation will not push for you`
            : allowed === "expired"
            ? `GitHub no longer accepts the sign-in codecast holds for you${who}, so it cannot confirm you may push to ${resolved.repository}. ${githubAccessAdvice("connect", "repo")}, then retry`
            : `the ${resolved.account_login} installation covers ${resolved.repository}, but GitHub could not confirm that you may push there. ${
                resolved.viewer_github_token ? "Retry in a moment" : `${githubAccessAdvice(resolved.viewer_github_gap ?? "link", "repo")} and retry`
              }`,
        };
      }
    }
    // Scoped to the repository git named, and to push access. GitHub refuses
    // (422) when the installation does not hold that permission, so a mint
    // that throws is a refusal the helper can print, not a crash.
    let minted: { token: string; expires_at: number; permissions?: Record<string, string> };
    try {
      minted = await getInstallationToken(ctx, {
        installation_id: resolved.installation_id,
        repository: args.repository,
      });
    } catch (e) {
      return {
        reason:
          `the codecast GitHub App on ${resolved.account_login} could not mint a push token for ${args.repository}: ` +
          `${(e as Error)?.message ?? "no reason given"}`,
      };
    }
    // Push access has to be PROVEN here, not assumed: this answer decides
    // whether the host reports itself as able to push, and a yes it cannot
    // back turns every push into a 403 nobody can explain. An unknown
    // permission map is therefore a refusal, and the device key carries on.
    if (grantsContentsWrite(minted.permissions) !== true) {
      return {
        reason:
          `the codecast GitHub App on ${resolved.account_login} cannot write to ${args.repository} ` +
          `(its contents permission is ${minted.permissions?.contents ?? "unknown"}) — an owner of ${resolved.account_login} ` +
          `accepts the App's write permission on GitHub, under installed GitHub Apps`,
      };
    }
    return {
      username: "x-access-token" as const,
      password: minted.token,
      expires_at: minted.expires_at,
      installation_id: resolved.installation_id,
    };
  },
});

// ---------------------------------------------------------------------------
// Live mirror of a cloud session into a laptop worktree (conversations.local_mirror)
// ---------------------------------------------------------------------------

/**
 * Start or stop mirroring a cloud session's tree to a laptop. Picks the laptop
 * with mirrorLaptops (the same choice the web menu labels), or the one the
 * caller named; queues cloud_live_sync on it and stamps the row so the web
 * shows starting or stopping at once. `overwrite` resumes a mirror that
 * stopped on a local edit, saving that edit to a backup ref first.
 */
/** Where a session's sync runs: the laptop and checkout that hold its copy, and the host it pairs with. */
async function syncTarget(ctx: any, userId: Id<"users">, conversationId: Id<"conversations">, prefer?: string) {
  const conv = await ctx.db.get(conversationId);
  if (!conv || conv.user_id.toString() !== userId.toString()) throw new Error("Unauthorized");
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const host = devices.find((d: any) => d.device_id === conv.owner_device_id);
  if (!host?.is_remote) throw new Error("This session does not run on a cloud host");
  if (!conv.project_path) throw new Error("The session has no working directory on the host yet");
  const now = Date.now();
  const laptops = mirrorLaptops(devices, conv, now, DEVICE_ONLINE_MS);
  // A running sync lives on its laptop; otherwise the named laptop, then the best one.
  const running = conv.local_mirror ? laptops.find((l) => l.device_id === conv.local_mirror.device_id) ?? { device_id: conv.local_mirror.device_id, root: "", online: false } : undefined;
  const target = running ?? (prefer ? laptops.find((l) => l.device_id === prefer) : undefined) ?? laptops[0];
  return { conv, devices, now, target, args: target ? { conversation_id: conversationId, host_device_id: conv.owner_device_id, remote_cwd: conv.project_path, local_root: target.root } : null };
}

export async function performSetLocalMirror(
  ctx: any,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  opts: { enable: boolean; deviceId?: string; overwrite?: boolean; mode?: LocalMirrorMode; resolve?: MirrorResolve },
): Promise<{ device_id: string; command_id: Id<"daemon_commands"> }> {
  if (opts.mode && !LOCAL_MIRROR_MODES.includes(opts.mode)) throw new Error(`unknown mirror mode ${opts.mode}`);
  if (opts.resolve && (!["laptop", "cloud"].includes(opts.resolve.keep) || (opts.resolve.paths && !Array.isArray(opts.resolve.paths)))) throw new Error("resolve names keep: laptop or cloud, and optional paths");
  const { conv, devices, now, target: found, args } = await syncTarget(ctx, userId, conversationId, opts.deviceId);
  // Starting on a named laptop moves the sync there; stopping always goes to the one running it.
  const target = opts.enable && opts.deviceId && found?.device_id !== opts.deviceId && !conv.local_mirror
    ? undefined
    : found;
  if (!target || !args) throw new Error("No laptop of yours has a checkout of this repository to sync with");
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "cloud_live_sync" as const,
    args: JSON.stringify({
      ...args,
      enable: opts.enable,
      ...(opts.overwrite ? { overwrite: true } : {}),
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.resolve ? { resolve: { keep: opts.resolve.keep, ...(opts.resolve.paths ? { paths: opts.resolve.paths.slice(0, 200).map(String) } : {}) } } : {}),
    }),
    created_at: now,
    target_device_id: target.device_id,
  });
  // A stop the laptop cannot answer now (offline) or was already asked for clears the row at
  // once; the queued command still tidies the laptop's job when it comes back.
  const laptop = devices.find((d: any) => d.device_id === target.device_id);
  const clearNow = !opts.enable && (!laptop || now - laptop.last_seen >= DEVICE_ONLINE_MS || conv.local_mirror?.status === "stopping");
  // A mode change or a conflict pick on a running mirror keeps its state until the laptop reports.
  const adjusting = opts.enable && !opts.overwrite && (opts.mode || opts.resolve) && conv.local_mirror?.device_id === target.device_id && conv.local_mirror.status !== "stopping";
  await ctx.db.patch(conversationId, {
    local_mirror: adjusting
      ? { ...conv.local_mirror, ...(opts.mode ? { mode: opts.mode } : {}), at: now }
      : opts.enable
      ? { ...(conv.local_mirror?.device_id === target.device_id ? conv.local_mirror : {}), device_id: target.device_id, status: "starting" as const, ...(opts.mode ? { mode: opts.mode } : {}), files: undefined, conflicts: undefined, error: undefined, at: now }
      : conv.local_mirror && !clearNow ? { ...conv.local_mirror, status: "stopping" as const, at: now } : undefined,
  });
  return { device_id: target.device_id, command_id: commandId };
}

export const SYNC_REQUEST_OPS = ["status", "pull", "push", "diff"] as const;

/**
 * `cast sync status|pull|push|diff` from an agent, on the host or a laptop:
 * the laptop that holds the session's copy (or, with none running, the best
 * laptop with its repo) does the work and answers on the command row. The
 * laptop checkout's state when the session started (its seed tree) is the
 * base a pull merges from when no sync runs.
 */
export async function performSyncRequest(
  ctx: any,
  userId: Id<"users">,
  conversationId: Id<"conversations">,
  req: { op: (typeof SYNC_REQUEST_OPS)[number]; paths?: string[]; ref?: string; callerDevice?: string },
) {
  if (!SYNC_REQUEST_OPS.includes(req.op)) throw new Error(`unknown sync op ${req.op}`);
  if (req.ref !== undefined && !/^[A-Za-z0-9._/-]{1,200}$/.test(req.ref)) throw new Error(`${req.ref} is not a branch or commit name`);
  const { conv, devices, now, target, args } = await syncTarget(ctx, userId, conversationId, req.callerDevice);
  if (!target || !args) throw new Error("No laptop of yours has a checkout of this repository");
  const laptop = devices.find((d: any) => d.device_id === target.device_id);
  if (!laptop || now - laptop.last_seen >= DEVICE_ONLINE_MS) throw new Error(`${laptop?.label ?? "Your laptop"} is offline; the sync runs through it`);
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "cloud_live_sync" as const,
    args: JSON.stringify({
      ...args,
      op: req.op,
      ...(req.paths?.length ? { paths: req.paths.slice(0, 200).map(String) } : {}),
      ...(req.ref ? { ref: req.ref } : {}),
      ...(conv.cloud_seed?.tree && conv.cloud_seed.device_id === target.device_id ? { seed_tree: conv.cloud_seed.tree } : {}),
    }),
    created_at: now,
    target_device_id: target.device_id,
  });
  return { command_id: commandId, device_id: target.device_id, label: laptop.label ?? null };
}

/** The CLI's door to the two calls above: an agent's verb, or a person's start, stop, mode or pick. */
export const requestSync = mutation({
  args: {
    api_token: v.optional(v.string()),
    /** A full id or a short one (its first seven characters), as people and agents name sessions. */
    conversation_id: v.string(),
    op: v.union(...SYNC_REQUEST_OPS.map((o) => v.literal(o)), v.literal("start"), v.literal("stop"), v.literal("keep")),
    paths: v.optional(v.array(v.string())),
    ref: v.optional(v.string()),
    keep: v.optional(v.union(v.literal("laptop"), v.literal("cloud"))),
    mode: v.optional(v.union(...LOCAL_MIRROR_MODES.map((m) => v.literal(m)))),
    caller_device_id: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const userId = await getAuthenticatedUserId(ctx, a.api_token);
    if (!userId) throw new Error("Authentication required");
    const found = await resolveConversationRefRanked(ctx, a.conversation_id, userId, (c: any) => c.user_id?.toString() === userId.toString());
    if (!found || found.user_id?.toString() !== userId.toString()) throw new Error(`${a.conversation_id} is not one of your sessions`);
    const conversationId = found._id as Id<"conversations">;
    if (a.op === "start" || a.op === "stop" || a.op === "keep") {
      if (a.op === "keep" && !a.keep) throw new Error("keep names laptop or cloud");
      const r = await performSetLocalMirror(ctx, userId, conversationId, {
        enable: a.op !== "stop",
        ...(a.op === "start" && a.caller_device_id ? { deviceId: a.caller_device_id } : {}),
        ...(a.mode ? { mode: a.mode } : {}),
        ...(a.op === "keep" ? { resolve: { keep: a.keep!, ...(a.paths?.length ? { paths: a.paths } : {}) } } : {}),
      });
      const laptop = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("device_id"), r.device_id)).first();
      return { ...r, label: laptop?.label ?? null, conversation_id: conversationId };
    }
    return performSyncRequest(ctx, userId, conversationId, { op: a.op, paths: a.paths, ref: a.ref, callerDevice: a.caller_device_id });
  },
});

/**
 * The laptop running a mirror reports its state: on landing and on state
 * change only. `status: "off"` clears the field. A report from a laptop that
 * no longer owns the row's mirror is ignored.
 */
export const reportLocalMirror = mutation({
  args: {
    api_token: v.optional(v.string()),
    conversation_id: v.id("conversations"),
    device_id: v.string(),
    status: v.union(...LOCAL_MIRROR_STATUSES.map((s) => v.literal(s)), v.literal("off")),
    ...localMirrorFields,
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const conv = await ctx.db.get(args.conversation_id);
    if (!conv || conv.user_id.toString() !== userId.toString()) return { recorded: false as const };
    if ((conv as any).local_mirror && (conv as any).local_mirror.device_id !== args.device_id) return { recorded: false as const };
    const { api_token: _, conversation_id: __, status, ...rest } = args;
    const prev = (conv as any).local_mirror ?? {};
    // A report carries what changed. What describes the sync (path, mode, what
    // stayed behind, the last landing) keeps its last value until a report
    // names it; what describes a state (its conflicts, the edited files, the
    // error) lasts while the status still says that state.
    const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    const holds = (field: "conflicts" | "files" | "error", state: string) => rest[field] ?? (status === state ? prev[field] : undefined);
    await ctx.db.patch(args.conversation_id, {
      local_mirror: status === "off" ? undefined : {
        ...prev, ...given, status,
        conflicts: holds("conflicts", "conflict")?.slice(0, 50),
        files: holds("files", "local_edit")?.slice(0, 50),
        error: holds("error", "error")?.slice(0, 500),
        ...(rest.skipped ? { skipped: rest.skipped.slice(0, 40) } : {}),
        at: Date.now(),
      },
    });
    return { recorded: true as const };
  },
});

/** What a mirroring laptop polls to tell a working session from an idle one, without touching the host. */
export const localMirrorActivity = query({
  args: { api_token: v.optional(v.string()), conversation_ids: v.array(v.id("conversations")) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const out: Array<{ conversation_id: string; message_count: number; status: string; mirror: string | null; owner_device_id: string | null; host_online: boolean }> = [];
    const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    const now = Date.now();
    for (const id of args.conversation_ids.slice(0, 50)) {
      const c: any = await ctx.db.get(id);
      if (!c || c.user_id.toString() !== userId.toString()) continue;
      const host = devices.find((d: any) => d.device_id === c.owner_device_id);
      out.push({
        conversation_id: id, message_count: c.message_count ?? 0, status: c.status, mirror: c.local_mirror?.status ?? null, owner_device_id: c.owner_device_id ?? null,
        // Awake is what lets the laptop send its own edits without waking the host up for them.
        host_online: !!host && now - host.last_seen < DEVICE_ONLINE_MS,
      });
    }
    return out;
  },
});

// ---------------------------------------------------------------------------
// A cloud host as the app shows it: the managing laptop's report and the web's actions
// ---------------------------------------------------------------------------

/**
 * A cloud host's own readiness (cloud/hostReadiness.ts), forwarded by the
 * heartbeat route in its own call: a shape this server does not know fails
 * here, never the heartbeat that keeps the host online.
 */
export const reportHostReadiness = mutation({
  args: { api_token: v.string(), device_id: v.string(), readiness: hostReadinessValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const device = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("device_id"), args.device_id)).first();
    if (!device?.is_remote) return { recorded: false as const };
    await ctx.db.patch(device._id, { host_readiness: args.readiness });
    return { recorded: true as const };
  },
});

/** The managing laptop writes what only it knows about a host (AWS state, cost, images, held logins, last action). */
export const reportCloudHost = mutation({
  args: { api_token: v.optional(v.string()), host_device_id: v.string(), report: cloudHostReportValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    const host = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("device_id"), args.host_device_id)).first();
    if (!host) return { recorded: false as const };
    const prev = (host as any).cloud_host;
    // An action the web just asked for stays "running" until its own outcome arrives.
    const lastAction = prev?.last_action?.status === "running" && (!args.report.last_action || args.report.last_action.at < prev.last_action.at) ? prev.last_action : args.report.last_action;
    await ctx.db.patch(host._id, { cloud_host: { ...args.report, images: args.report.images.slice(0, 20), logins_held: args.report.logins_held.slice(0, 30), ...(lastAction ? { last_action: lastAction } : {}) } });
    return { recorded: true as const };
  },
});

/**
 * Settings > Machines: turn autoscale on or off with this Linux host as the
 * template. Only the policy is stored; the laptop that prepares a placement
 * reads it and does the waking and launching (cli cloud/hostHeadroom).
 */
export async function performSetCloudAutoscale(ctx: any, userId: Id<"users">, hostDeviceId: string, policy: { enabled: boolean; max_extra: number; size: string }) {
  const host = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).filter((q: any) => q.eq(q.field("device_id"), hostDeviceId)).first();
  if (!host?.is_remote) throw new Error("Not a cloud host of yours");
  if (!/linux/i.test(host.platform ?? "")) throw new Error("Autoscale adds Linux hosts; a Mac needs a dedicated host first");
  if (!(CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES as readonly number[]).includes(policy.max_extra)) throw new Error(`autoscale adds 1 to ${Math.max(...CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES)} hosts`);
  if (!isCloudHostSize(policy.size)) throw new Error(`unknown host size ${policy.size}`);
  await ctx.db.patch(host._id, { cloud_autoscale: { enabled: policy.enabled, max_extra: policy.max_extra, size: policy.size, at: Date.now() } });
}

/** Set a host's autoscale policy: the CLI's `cast hosts autoscale`. The web
 *  writes it through the store's setCloudAutoscale dispatch. */
export const setCloudAutoscale = mutation({
  args: {
    api_token: v.optional(v.string()),
    host_device_id: v.string(),
    enabled: v.boolean(),
    max_extra: v.number(),
    size: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Authentication required");
    await performSetCloudAutoscale(ctx, userId, args.host_device_id, { enabled: args.enabled, max_extra: args.max_extra, size: args.size });
    return { enabled: args.enabled, max_extra: args.max_extra, size: args.size };
  },
});

/** The caller's autoscale policies that are on, by template device: what `cast cloud start` reads before choosing a host. */
export const autoscalePolicies = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
    return devices
      .filter((d: any) => d.cloud_autoscale?.enabled)
      .map((d: any) => ({ device_id: d.device_id as string, max_extra: d.cloud_autoscale.max_extra as number, size: d.cloud_autoscale.size as string }));
  },
});

/**
 * The web's action on a cloud host: queued on the laptop that manages it (its
 * cloud_host report names it), else the most recently seen online laptop.
 * The host's row shows it as running at once; the laptop's next report
 * carries the outcome.
 */
export async function performCloudHostAction(ctx: any, userId: Id<"users">, hostDeviceId: string, action: CloudHostAction, arg?: string) {
  if (!CLOUD_HOST_ACTIONS.includes(action)) throw new Error(`unknown action ${action}`);
  // The one argument an action takes: the image to delete, or the size of the
  // new host a clone launches (CLOUD_HOST_SIZES, the sizes the app prices).
  if (action === "clone" && !isCloudHostSize(arg)) throw new Error(`unknown host size ${arg}`);
  const devices = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  const host = devices.find((d: any) => d.device_id === hostDeviceId);
  if (!host?.is_remote) throw new Error("Not a cloud host of yours");
  const now = Date.now();
  const online = devices.filter((d: any) => !d.is_remote && now - d.last_seen < DEVICE_ONLINE_MS).sort((a: any, b: any) => b.last_seen - a.last_seen);
  const manager = online.find((d: any) => d.device_id === host.cloud_host?.managed_by) ?? online[0];
  if (!manager) throw new Error("No laptop of yours is online to act on the host");
  const commandId = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "cloud_host_action" as const,
    args: JSON.stringify({ host_device_id: hostDeviceId, action, ...(action === "clone" ? { instance_type: arg } : arg ? { image_id: arg } : {}) }),
    created_at: now,
    target_device_id: manager.device_id,
  });
  if (host.cloud_host) await ctx.db.patch(host._id, { cloud_host: { ...host.cloud_host, last_action: { action, status: "running" as const, at: now } } });
  return { command_id: commandId, managed_by: manager.device_id };
}
