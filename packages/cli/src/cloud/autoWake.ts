/**
 * The daemon's own start of a sleeping cloud host that has work waiting. The
 * server lists such a host on every beat until it answers, so a start that
 * failed is tried again on the next one. The exception is an account the
 * provider has blocked: no retry changes that answer, so the next automatic
 * try waits REFUSED_START_WAIT_MS. The refusal is kept on the host's registry
 * entry (hosts/providers/ec2Start.ts), so the wait outlives a daemon restart
 * and ends as soon as any start works. A person's own start never comes
 * through here and always tries.
 */

import type { CloudHost } from "../browser/cloudHost.js";
import type { HostReports } from "./hostReports.js";

export const REFUSED_START_WAIT_MS = 6 * 60 * 60_000;

export interface AutoWakeDeps {
  isRemoteDevice: () => boolean;
  hostForDevice: (deviceId: string) => Pick<CloudHost, "id" | "startRefused"> | undefined;
  hostReports: () => Promise<Pick<HostReports, "run" | "held">>;
  log: (line: string, level?: "warn") => void;
  now?: () => number;
}

/** Until when the last refusal holds back the next automatic start, or undefined when it does not. */
export function startHeldUntil(host: Pick<CloudHost, "startRefused">, now: number): number | undefined {
  const at = host.startRefused?.at;
  // A time ahead of this clock (the clock was set back) holds nothing.
  if (typeof at !== "number" || at > now) return undefined;
  const until = at + REFUSED_START_WAIT_MS;
  return now < until ? until : undefined;
}

export class AutoWake {
  // One wake per device at a time, and one line per device for a host this
  // machine cannot start or is holding: the server's request stands until the
  // host's own beat clears it, so every beat would repeat the same story.
  private inFlight = new Set<string>();
  private unknownLogged = new Set<string>();
  private heldLogged = new Map<string, number>();

  constructor(private deps: AutoWakeDeps) {}

  async wake(deviceId: string, label?: string): Promise<void> {
    const { log } = this.deps;
    if (this.deps.isRemoteDevice() || this.inFlight.has(deviceId)) return;
    const name = label ?? deviceId.slice(0, 8);
    const host = this.deps.hostForDevice(deviceId);
    if (!host) {
      if (!this.unknownLogged.has(deviceId)) {
        this.unknownLogged.add(deviceId);
        log(`[CLOUD] work is waiting for ${name} but this machine's host registry has no entry for it — another machine (or \`cast hosts wake\`) must boot it`);
      }
      return;
    }
    this.inFlight.add(deviceId);
    try {
      const until = startHeldUntil(host, (this.deps.now ?? Date.now)());
      if (until !== undefined) return await this.hold(deviceId, name, host, until);
      log(`[CLOUD] waking ${host.id} (${name}) — work is queued for it`);
      // Through the host reports, like the web's Wake button: "wake running",
      // then its outcome, reach the host's row, and the session waiting on this
      // host shows each as it happens.
      const res = await (await this.deps.hostReports()).run(deviceId, "wake", ["cloud", "wake", host.id], 6 * 60 * 1000);
      if (res.ok) log(`[CLOUD] ${host.id} is up: ${res.tail.split(" · ").pop()}`);
      else log(`[CLOUD] wake of ${host.id} failed (exit ${res.code}): ${res.tail}`, "warn");
    } finally {
      this.inFlight.delete(deviceId);
    }
  }

  /** Say once per refusal, in the log and on the host's row, that the start waits and until when. */
  private async hold(deviceId: string, name: string, host: Pick<CloudHost, "id" | "startRefused">, until: number): Promise<void> {
    const { at, detail } = host.startRefused!;
    if (this.heldLogged.get(deviceId) === at) return;
    const why = `${detail} (next automatic try after ${new Date(until).toISOString().slice(0, 16).replace("T", " ")} UTC)`;
    if (!(await (await this.deps.hostReports()).held(deviceId, "wake", why))) return;
    this.heldLogged.set(deviceId, at);
    this.deps.log(`[CLOUD] not waking ${host.id} (${name}): ${why}`, "warn");
  }
}
