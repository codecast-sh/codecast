// When news from GitHub is dated. It arrives a few seconds after what it tells, and hours after when a delivery waited
// for a full backend or was sent again (githubMissedDeliveries).

const LATE_MS = 60_000;

/**
 * When a landing counts from, against the task's own pushes: when we heard, as long as that was within a minute, since
 * GitHub's times are whole seconds and news of one moment is best kept in the order it came. One heard later is dated
 * by GitHub, a minute on, so what was heard promptly right after it still counts as part of it.
 */
export const landedBy = (happened: number, heard: number): number => Math.min(heard, happened + LATE_MS);

/** GitHub's time for a push or pull request change, when we heard of it late. The minute is the landing's alone: here it would put an old push after its own landing. */
export const lateMadeAt = (happened: number, heard: number): number | undefined => (heard - happened > LATE_MS ? happened : undefined);

/** When an event's push or pull request change was made (`made_at`, kept only for late news). */
export const eventMadeAt = (event: { made_at?: number; created_at: number }): number => event.made_at ?? event.created_at;

/** GitHub's time for a text, in whole seconds and not always named, and its delivery's place in the order of arrival. */
type TextTime = { at?: number; arrived?: number };

/** Whether GitHub sent the text `said` before the one we hold: by its own times, and where those do not tell, as they arrived. */
export const isOlderText = (held: TextTime, said: TextTime): boolean =>
  held.at && said.at && held.at !== said.at ? said.at < held.at : (said.arrived ?? 0) < (held.arrived ?? 0);

export const arrivedAt = (event: { _creationTime?: number; created_at: number }): number => event._creationTime ?? event.created_at;
