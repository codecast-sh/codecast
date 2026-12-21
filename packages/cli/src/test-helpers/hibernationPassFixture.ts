// The injected-io fixture the hibernation pass tests share (daemon.hibernation*.test.ts): every dependency comes
// through HibernationPassIo, so no tmux, no Convex and no transcript is needed.
import type { AgentStatus } from "@codecast/shared/contracts";
import { hibernateSessionNow, trackSessionPaneForTests, type HibernationPassIo } from "../daemon.js";
import { hibernationPolicyFor, type MachineStrain } from "../hibernation.js";
import type { ConversationLifecycle } from "../syncService.js";

export const NOW = 1_000_000_000_000;

export type Fixture = {
  io: HibernationPassIo;
  parked: string[];
  sessions: string[];
  /** The command path, on the same io the pass runs on. */
  hibernate(sessionId: string): Promise<{ result?: string; error?: string }>;
};

export const tracked: string[] = [];

export type FixtureOpts = {
  count: number;
  maxLive?: number;
  idleMs?: number;
  maxPerPass?: number;
  attached?: (i: number) => number;
  awakeIdleMs?: (i: number) => number;
  subagentActiveAgoMs?: (id: string) => number;
  sidecarMtimeMs?: (id: string) => number | null;
  transcriptLastRealMs?: (id: string) => number | null;
  lifecycle?: (id: string) => ConversationLifecycle | null;
  canReapPidTree?: (id: string) => boolean;
  deliveryActive?: (id: string) => boolean;
  /** Per-session daemon memory: the status the daemon last sent, and the resume clock. */
  facts?: (i: number) => { status?: AgentStatus; resumedAt?: number };
  /** Same tmux name for every session: a parent running a subagent in its pane. */
  onePane?: boolean;
  /** The machine's last strain reading, as the resource tick records it. */
  strain?: MachineStrain | null;
  /** Config's hibernate_strain_idle_ms. */
  strainIdleMs?: number;
  /** Since each session's transcript last held a real message. */
  transcriptIdleMs?: (i: number) => number;
};

export function fixture(opts: FixtureOpts): Fixture {
  const sessions = Array.from({ length: opts.count }, (_, i) => `hib-test-${String(i).padStart(3, "0")}`);
  const tmuxOf = (id: string) => (opts.onePane ? "cc-resume-shared" : `cc-resume-${id}`);
  const conversationIds: Record<string, string> = {};
  sessions.forEach((id, i) => {
    trackSessionPaneForTests(id, tmuxOf(id), { status: "idle", ...(opts.facts ? opts.facts(i) : {}) });
    tracked.push(id);
    conversationIds[id] = `conv-${i}`;
  });
  const parked: string[] = [];
  const io: HibernationPassIo = {
    terminal: async () => ({ stdout: "" }),
    // The daemon's own derivation, so strain is read the way production reads it.
    policy: () => ({
      ...hibernationPolicyFor({ max_live_sessions: opts.maxLive ?? 0, hibernate_idle_ms: opts.idleMs ?? 0, hibernate_strain_idle_ms: opts.strainIdleMs }, opts.strain ?? null, NOW),
      maxPerPass: opts.maxPerPass ?? 5,
    }),
    tmuxSessions: async () => {
      const m = new Map<string, number>();
      sessions.forEach((id, i) => m.set(tmuxOf(id), opts.attached ? opts.attached(i) : 0));
      return m;
    },
    awakeIdleMs: (id) => (opts.awakeIdleMs ? opts.awakeIdleMs(sessions.indexOf(id)) : 0),
    subagentActiveAgoMs: (id) => (opts.subagentActiveAgoMs ? opts.subagentActiveAgoMs(id) : Infinity),
    conversationIds: () => conversationIds,
    askSidecarMtimeMs: async (id) => (opts.sidecarMtimeMs ? opts.sidecarMtimeMs(id) : null),
    transcriptLastRealMs: async (id) => (opts.transcriptLastRealMs ? opts.transcriptLastRealMs(id) : null),
    transcriptIdleMs: async (id) => (opts.transcriptIdleMs ? opts.transcriptIdleMs(sessions.indexOf(id)) : NaN),
    lifecycle: async (_conv, id) => (opts.lifecycle ? opts.lifecycle(id) : lifecycleOf({})),
    canReapPidTree: (id) => (opts.canReapPidTree ? opts.canReapPidTree(id) : true),
    deliveryActive: (id) => (opts.deliveryActive ? opts.deliveryActive(id) : false),
    inspectTarget: async (id) => ({ session: "$1", pane: "%1", pid: 100, agentPid: 100, start: "start", stamp: id, conversationStamp: "" }),
    park: async (id) => { parked.push(id); return true; },
    now: () => NOW,
  };
  return { io, parked, sessions, hibernate: (id) => hibernateSessionNow(id, undefined, io) };
}

export const lifecycleOf = (over: Partial<ConversationLifecycle>): ConversationLifecycle => ({
  status: "active",
  inboxKilledAt: null,
  inboxStashedAt: null,
  inboxDismissedAt: null,
  inboxPinnedAt: null,
  hideStateKnown: true,
  hasPendingMessages: false,
  loopState: null,
  source: "lifecycle",
  ...over,
});
export const armedLoop = (wakeupAt: number) => ({ status: "armed" as const, wakeup_at: wakeupAt, armed_at: wakeupAt - 600_000, event_at: wakeupAt - 600_000 });

/** Forget every session a fixture tracked: each test file runs it after each test. */
export function releaseTrackedSessions(): void {
  for (const id of tracked.splice(0)) trackSessionPaneForTests(id, null);
}
