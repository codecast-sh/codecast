import { isHostedAgentType, type WorkState } from "@codecast/shared/contracts";

/** `quiet`: a resting state the runner pill already shows, so the header
 *  draws only the dot and keeps the word in its hover. */
export type StatusPillSpec = { tone: string; dot: string; label: string; short: string; quiet?: boolean };

const LIVE_TONES = {
  thinking: { tone: "text-sol-violet", dot: "animate-pulse bg-sol-violet", label: "Thinking", short: "Think" },
  compacting: { tone: "text-amber-400", dot: "animate-pulse bg-amber-400", label: "Compacting", short: "Compact" },
  waiting: { tone: "text-sol-blue", dot: "animate-pulse bg-sol-blue", label: "Sleeping", short: "Sleeping" },
  dormant: { tone: "text-sol-blue", dot: "animate-pulse bg-sol-blue", label: "Sleeping", short: "Sleeping" },
  permission_blocked: { tone: "text-sol-orange", dot: "animate-pulse bg-sol-orange", label: "Needs You", short: "Input" },
  starting: { tone: "text-sol-cyan", dot: "animate-pulse bg-sol-cyan", label: "Starting", short: "Start" },
  resuming: { tone: "text-sol-cyan", dot: "animate-pulse bg-sol-cyan", label: "Resuming", short: "Rsum" },
  connected: { tone: "text-sol-cyan", dot: "animate-pulse bg-sol-cyan", label: "Connected", short: "Conn" },
  working: { tone: "text-emerald-400", dot: "animate-pulse bg-emerald-400", label: "Working", short: "Work" },
} as const satisfies Record<string, StatusPillSpec>;

const DELIVERING: Record<string, StatusPillSpec> = {
  starting: { tone: "text-sol-cyan", dot: "bg-sol-cyan animate-pulse", label: "Starting", short: "Start" },
  resuming: { tone: "text-sol-cyan", dot: "bg-sol-cyan animate-pulse", label: "Resuming", short: "Rsum" },
  connected: { tone: "text-sol-cyan", dot: "bg-sol-cyan animate-pulse", label: "Delivering", short: "Dlvr" },
};

const DISCONNECTED: StatusPillSpec = { tone: "text-sol-text-dim/60", dot: "bg-sol-text-dim/30", label: "Disconnected", short: "Disc", quiet: true };

/**
 * What the conversation header's status pill says for a daemon-reported agent
 * status. A hibernated session shows nothing here (the composer's status line
 * says so, and the daemon lifts the park on send). A disconnected session
 * shows its pending delivery or "Disconnected"; a connected one shows its live
 * status, or "Working" when there is no status but the transcript is moving.
 * A waiting or dormant status reads Sleeping, which says who acts next: where
 * the inbox places the row in another state (`placed`: a pinned block over
 * open background work is Needs you, jx78b43), it shows nothing rather than
 * contradict the rail and the pin. A booting status the inbox places under
 * Needs you is stuck on a screen, and says so.
 */
export function agentStatusPillSpec(
  agentStatus: string | undefined,
  { disconnected, live, placed = null }: { disconnected: boolean; live: boolean; placed?: WorkState | null },
): StatusPillSpec | null {
  if (agentStatus === "hibernated") return null;
  if (disconnected) return (agentStatus && DELIVERING[agentStatus]) || DISCONNECTED;
  if ((agentStatus === "waiting" || agentStatus === "dormant") && placed && placed !== "dormant") return null;
  // Stuck on its way up (its first message held at a sign-in): the person moves next.
  if (placed === "needs_input" && agentStatus && DELIVERING[agentStatus]) return LIVE_TONES.permission_blocked;
  if (agentStatus) return LIVE_TONES[agentStatus as keyof typeof LIVE_TONES] ?? null;
  return live ? LIVE_TONES.working : null;
}

/**
 * Whether an active session's process is gone: its row says it is not
 * connected (a row that does not say, seeded from a summary, does not count)
 * and the transcript has not moved recently. Never a hosted assistant
 * conversation, which has no process: it runs a turn when the person writes.
 */
export function sessionDisconnected({
  active,
  isConnected,
  recentlyMoved,
  agentType,
}: {
  active: boolean;
  isConnected: boolean | undefined;
  recentlyMoved: boolean;
  agentType: string | undefined;
}): boolean {
  return active && isConnected === false && !recentlyMoved && !isHostedAgentType(agentType);
}
