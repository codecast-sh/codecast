import { defineTable } from "convex/server";
import { v } from "convex/values";

const kind = v.union(v.literal("agent"), v.literal("browser"), v.literal("simulator"), v.literal("tool"), v.literal("app"), v.literal("system"));
export const resourcePoint = v.object({
  at: v.number(), cpuPercent: v.optional(v.number()), memoryTotal: v.number(), memoryAvailable: v.number(),
  memoryAvailableIsEstimate: v.boolean(), compressedBytes: v.optional(v.number()), swapUsedBytes: v.optional(v.number()),
  memoryUsableBytes: v.optional(v.number()), swapBytesPerSecond: v.optional(v.number()), diskFreeBytes: v.optional(v.number()),
  pressure: v.union(v.literal("normal"), v.literal("elevated"), v.literal("critical"), v.literal("unknown")),
  load1: v.number(), logicalCpus: v.number(), processCount: v.optional(v.number()), threadCount: v.optional(v.number()),
  diskReadBytesPerSecond: v.optional(v.number()), diskWriteBytesPerSecond: v.optional(v.number()),
  networkReceivedBytesPerSecond: v.optional(v.number()), networkSentBytesPerSecond: v.optional(v.number()),
  governor: v.optional(v.union(v.literal("calm"), v.literal("busy"), v.literal("over"))),
});
export const resourceSnapshot = v.object({
  version: v.literal(1), deviceId: v.string(), platform: v.string(), sample: resourcePoint,
  processes: v.array(v.object({
    pid: v.number(), ppid: v.number(), startedAt: v.optional(v.number()), name: v.string(), kind,
    cpu: v.number(), rss: v.number(), sessionId: v.optional(v.string()), sharedSessionIds: v.optional(v.array(v.string())), // `true` came from the first daemons to report it, before the route was recorded.
    detached: v.optional(v.union(v.literal("tmux"), v.literal("background"), v.literal(true))),
    localData: v.optional(v.object({ bytes: v.number(), files: v.number(), root: v.string() })),
    background: v.optional(v.literal(true)),
  })),
  groups: v.array(v.object({ kind, cpu: v.number(), rss: v.number(), processCount: v.number() })),
  omittedProcessCount: v.number(), collectionDurationMs: v.number(), limitations: v.array(v.string()),
  processesAt: v.optional(v.number()),
  waitingJobs: v.optional(v.array(v.object({ kind: v.literal("typecheck"), project: v.string(), conversationId: v.optional(v.string()), at: v.number() }))),
});
export const machineResourceTables = {
  machine_resources: defineTable({
    user_id: v.id("users"), device_id: v.string(), received_at: v.number(),
    snapshot: resourceSnapshot, history: v.array(resourcePoint),
    // The last overload notification for this machine (machineResources.overloadAlertDue):
    // the episode it announced (since, level), when it rang (at), and the last
    // report that still had an incident (seen), so one episode rings once.
    overload_alert: v.optional(v.object({ since: v.number(), level: v.union(v.literal("elevated"), v.literal("critical")), at: v.number(), seen: v.optional(v.number()) })),
    // Sessions a person put at background priority on this machine. Handed to
    // the daemon with every report answer; it lowers each process they own.
    background_sessions: v.optional(v.array(v.string())),
    // When a person last pressed "Park idle sessions" for this machine
    // (requestIdlePark). Handed to the daemon with every report answer; it
    // parks the sessions idle past its strain bar once per new value.
    idle_park_requested_at: v.optional(v.number()),
    // Each local session's isUnattendedConversation verdict and when it was read
    // (machineResources.unattendedSessions). A conversation row changes with
    // every message, so reading it in each report made the report collide with
    // the session's own writes; the verdict's flags are set when a session starts.
    session_attendance: v.optional(v.array(v.object({
      session_id: v.string(), conversation_id: v.optional(v.id("conversations")), unattended: v.boolean(), at: v.number(),
      // The priority the session's work-queue rank comes from (lib/startQueueRank rankPriorityId), read with the
      // verdict and only for the machine owner's own sessions: the report's `ranks` answer.
      priority_id: v.optional(v.id("priorities")),
    }))),
  }).index("by_user", ["user_id"]).index("by_user_device", ["user_id", "device_id"]),
};
