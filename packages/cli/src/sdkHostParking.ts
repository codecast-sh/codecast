// Parking the sessions the Claude SDK backend hosts, which have no pane: one
// host behind every gate a pane park applies, the idle pass over all of them,
// and the quicker pass over hosts a usage limit stopped. A one-shot timer that
// Codecast can take over moves with the park (loopTransfer.ts).
import * as fs from "node:fs";
import type { AgentStatus, LoopState as ParkLoop } from "@codecast/shared/contracts";
import type { ClaudeSdkBackend } from "./claudeSdk/backend.js";
import type { HibernationPassIo } from "./daemon.js";
import {
  expectHibernationExit, hibernationBlockReason, hibernationRefusalReason, parkSdkHostedSession, sdkHibernationPolicy, sdkHostedSessions,
  type HibernationCandidate, type HibernationPolicy, type HibernationSource,
} from "./hibernation.js";
import { deviceId } from "./remote/device.js";

export interface SdkParkingDeps {
  backend(): ClaudeSdkBackend | null;
  /** The daemon's own facts, which a test overrides per call. */
  io: HibernationPassIo;
  hibernated: { has(sessionId: string): boolean };
  knownStatus(sessionId: string): AgentStatus | undefined;
  resumedAt(sessionId: string): number | undefined;
  candidate(sessionId: string, where: string, conversationId: string, attached: number, sharedPane: boolean, io: HibernationPassIo, now: number): HibernationCandidate;
  workRefusal(sessionId: string, transcript: string, processStartMs: number, transfer?: ParkLoop): Promise<string | null>;
  passOnce(io: HibernationPassIo, policy: HibernationPolicy, source: HibernationSource<HibernationPassIo>): Promise<number>;
  markParked(sessionId: string, where: string, conversationId: string, idleHours: number): void;
  drainTransfers(): void;
  log(line: string): void;
  reaperLog(line: string, mirror?: boolean): void;
}

export function createSdkHostParking(d: SdkParkingDeps) {
  /** A session an SDK host runs, as the policy reads it: no pane, so nobody attached and no process shared. */
  function sdkHibernationCandidate(sessionId: string, conversationId: string, io: HibernationPassIo, now: number): HibernationCandidate {
    return d.candidate(sessionId, `sdk:${conversationId}`, conversationId, 0, false, io, now);
  }

  /** Park one SDK-hosted session (parkSdkHostedSession) behind every gate a pane park applies. Null when parked. */
  function parkSdkCandidate(cand: HibernationCandidate, io: HibernationPassIo): Promise<string | null> {
    const { sessionId } = cand;
    const conversationId = cand.conversationId;
    const backend = d.backend();
    if (!backend || !conversationId) return Promise.resolve("no-live-host");
    const host = backend.hostSnapshot(conversationId);
    if (!host || (backend.specFor(conversationId)?.agent ?? "claude") !== "claude" || host.claudeSessionId !== sessionId || host.status !== "idle" || host.pending.length) return Promise.resolve("host-not-idle");
    let transfer: ParkLoop | undefined;
    let evidence: { file: string; size: number; mtimeMs: number } | undefined;
    return parkSdkHostedSession(cand, conversationId, {
      backend,
      refusal: () => hibernationRefusalReason(cand, { ...io, acceptLoop(loop) {
        if (!io.transfers || loop.status !== "armed" || !loop.prompt?.trim() || loop.wakeup_at <= io.now() + 60_000) return false;
        transfer = loop;
        return true;
      } }),
      unchanged: () => {
        const live = backend.hostSnapshot(conversationId);
        if (!live || live.pid !== host.pid || live.startedAt !== host.startedAt || live.claudeSessionId !== sessionId ||
          live.status !== "idle" || live.pending.length || !evidence || (transfer && transfer.wakeup_at <= io.now() + 30_000)) return false;
        const stat = fs.statSync(evidence.file);
        return stat.size === evidence.size && stat.mtimeMs === evidence.mtimeMs &&
          d.knownStatus(sessionId) === cand.status && !io.deliveryActive(sessionId, conversationId) && !d.hibernated.has(sessionId);
      },
      transcript: () => io.sdkTranscript?.(sessionId) ?? null,
      workRefusal: async (file, sinceMs) => {
        const { size, mtimeMs } = await fs.promises.stat(file);
        const refusal = await d.workRefusal(sessionId, file, sinceMs, transfer);
        if (refusal) return refusal;
        evidence = { file, size, mtimeMs };
        if (transfer && !await io.transfers?.prepare({
          ticket: { conversation_id: conversationId, session_id: sessionId, device_id: deviceId(),
            armed_at: transfer.armed_at, wakeup_at: transfer.wakeup_at, prompt: transfer.prompt! },
          owner: { pid: host.pid, sessionId: host.sessionId }, transcript: file, size,
        })) return "loop-not-accepted";
        return null;
      },
      expectExit: () => expectHibernationExit(sessionId),
      markParked: () => {
        d.markParked(sessionId, cand.tmux, conversationId, Math.round(cand.awakeIdleMs / 3600000));
        if (transfer && io.transfers === d.io.transfers) d.drainTransfers();
      },
    });
  }

  async function sdkHibernationPass(io: HibernationPassIo, policy: HibernationPolicy) {
    const sdkPolicy = sdkHibernationPolicy(policy);
    const backend = d.backend();
    if (!sdkPolicy || !backend) return 0;
    return d.passOnce(io, sdkPolicy, {
      name: "sdk hibernation", concurrency: 4,
      collect: async (io) => sdkHostedSessions(backend, (id) => d.hibernated.has(id)).map((s) => sdkHibernationCandidate(s.sessionId, s.conversationId, io, io.now())),
      park: (cand, io) => parkSdkCandidate(cand, io),
      // The shared gates; the in-process work check and the last look at the stop are the real park's.
      preview: (cand, io) => hibernationRefusalReason(cand, io),
    });
  }

  /** An SDK host stopped by a limit. The limit ended this very resume, so it supersedes the resume's grace period. */
  function limitedSdkCandidate(sessionId: string, conversationId: string, io: HibernationPassIo): HibernationCandidate {
    return { ...sdkHibernationCandidate(sessionId, conversationId, io, io.now()), resumedAgoMs: Infinity };
  }

  function parkStoppedSdkHost(sessionId: string, conversationId: string, io: HibernationPassIo): Promise<string | null> {
    return parkSdkCandidate(limitedSdkCandidate(sessionId, conversationId, io), io);
  }

  // Only a finished turn whose limit the server has recorded may skip the
  // normal idle and resume delays. The server still decides when to continue.
  let limitCursor = 0;
  async function parkLimitedHosts(overrides: Partial<HibernationPassIo> = {}) {
    const io = { ...d.io, ...overrides };
    const policy = io.policy();
    const backend = d.backend();
    if (!backend || !policy.sdkIdleMs || policy.sdkIdleMs < 0 || policy.dryRun) return 0;
    const now = io.now();
    const limited = sdkHostedSessions(backend, id => d.hibernated.has(id)).filter(({ conversationId }) => {
      const host = backend.hostSnapshot(conversationId);
      return host?.status === "idle" && !host.pending.length && host.lastError?.kind === "rate_limit" &&
        now - host.lastError.at >= 60_000;
    });
    const count = Math.min(limited.length, 16);
    let parked = 0;
    for (let i = 0; i < count; i++) {
      const { sessionId, conversationId } = limited[limitCursor++ % limited.length];
      const errorAt = backend.hostSnapshot(conversationId)?.lastError?.at;
      if (!errorAt || errorAt < (d.resumedAt(sessionId) ?? 0)) continue;
      if (hibernationBlockReason(limitedSdkCandidate(sessionId, conversationId, io))) continue;
      const life = await io.lifecycle(conversationId, sessionId);
      if (life?.limitedSession?.session !== sessionId || life.limitedSession.device !== deviceId()) continue;
      const current = backend.hostSnapshot(conversationId);
      if (current?.lastError?.at !== errorAt || current.lastError.kind !== "rate_limit") continue;
      if (!await parkStoppedSdkHost(sessionId, conversationId, { ...io, lifecycle: async () => life })) parked++;
    }
    if (parked) d.reaperLog(`parked ${parked} rate-limited SDK hosts`, false);
    return parked;
  }

  // Each sweep runs at most once at a time, independently of the pane reaper.
  // parkSdkHostedSession serializes manual, limited and ordinary parks per host.
  function startSdkSweeps() {
    // Inspect hosts as they reattach. On a loaded Mac, waiting for hundreds
    // of serial host probes can delay even the first idle pass by minutes.
    const schedule = (ms: number, sweep: () => Promise<number>) => {
      const run = async () => {
        let next = ms;
        try {
          const parked = await sweep();
          // A full batch means the pass may have left eligible hosts behind.
          if (parked >= 32) next = 15_000;
        } catch (error) { d.log(`[HIBERNATE] SDK pass failed: ${String(error)}`); }
        finally { setTimeout(run, next).unref(); }
      };
      setTimeout(run, 15_000).unref();
    };
    schedule(30_000, () => parkLimitedHosts());
    schedule(60_000, () => sdkHibernationPass(d.io, d.io.policy()));
  }

  return { sdkHibernationCandidate, parkSdkCandidate, parkStoppedSdkHost, sdkHibernationPass, parkLimitedHosts, startSdkSweeps };
}
