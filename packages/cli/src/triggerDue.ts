// Which due trigger runs a poll may start while the machine is "over" (split out of taskScheduler.ts for its line cap).
import { firesUnderLoad } from "@codecast/shared/contracts";

/** While the machine is "over", a due run waits for room, but no longer than this: the level holds as long as any
 *  session is confined, so a Mac running hundreds of sessions can stay "over" all day (44 triggers up to 12 hours
 *  late, the Union line's slot governor among them, 2026-10-26). */
export const TRIGGER_STARVE_MS = 30 * 60_000;

/** The due runs a poll may start: all of them with room; at "over", what fires under load (firesUnderLoad) plus the
 *  oldest other run, once it has waited TRIGGER_STARVE_MS. A run started so is unattended, so the governor confines it
 *  like any other. */
export function startableDue<T extends { run_at?: number } & Parameters<typeof firesUnderLoad>[0]>(due: readonly T[], admitted: boolean, now: number): T[] {
  if (admitted) return [...due];
  const starts: T[] = [];
  let oldest: T | undefined;
  for (const task of due) {
    if (firesUnderLoad(task)) starts.push(task);
    else if (task.run_at !== undefined && now - task.run_at >= TRIGGER_STARVE_MS && task.run_at < (oldest?.run_at ?? Infinity)) oldest = task;
  }
  if (oldest) starts.push(oldest);
  return starts;
}
