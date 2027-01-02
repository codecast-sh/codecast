// Whether a machine is over the state its note describes (isConditionReservation): the one answer for a change's first
// start (anyMachine) and for a stopped run's restart (owedRules). Facts in, no reads.
import { isConditionReservation } from "@codecast/shared/contracts";
import { roomOf } from "@codecast/shared/contracts/workQueue";
import { usageLeft, type MeteredDevice } from "./deviceUsage";

/** Free disk a machine needs before a change run starts there by itself (@eng, 2026-12-28). */
export const RESTART_MIN_DISK_BYTES = 25 * 1024 ** 3;

type Sample = NonNullable<Parameters<typeof roomOf>[1]> & { diskFreeBytes?: number; load1?: number; logicalCpus?: number };
type Noted = MeteredDevice & { reserved_for?: string | null };

/** How strained a machine is, in steps of twice its cores' worth of load: 0 is not overloaded. Critical memory pressure is at least the first step. */
export const strain = (s: Sample): number => Math.max(s.pressure === "critical" ? 1 : 0, Math.floor((s.load1 ?? 0) / (2 * Math.max(1, s.logicalCpus ?? 1))));

export const overloaded = (s: Sample): boolean => strain(s) > 0;

/** Whether a machine's readings show it well clear of any shortage: memory, load, and twice the disk a run needs, so one just above the line does not go back and forth. */
const wellClear = (s: Sample | null | undefined, now: number): boolean =>
  !!s && s.load1 !== undefined && !overloaded(s) && roomOf({ device_id: "", online: true }, s, now).state === "room" && (s.diskFreeBytes ?? 0) >= 2 * RESTART_MIN_DISK_BYTES;

/** Whether readings answer the machine's note: usage for a note that an account ran out, the machine's own state for any other. What is not known answers nothing. */
export function conditionOver(device: Noted, sample: Sample | null | undefined, now: number): boolean {
  if (!isConditionReservation(device)) return true;
  const agent = /^(?:its |the )?(claude|codex)\b/i.exec(device.reserved_for!.trim())?.[1].toLowerCase() as "claude" | "codex" | undefined;
  return agent ? usageLeft(device, agent, now) : wellClear(sample, now);
}
