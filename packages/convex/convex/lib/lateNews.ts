// When news from GitHub is dated. It arrives a few seconds after what it tells, and hours after when a delivery waited
// for a full backend or was sent again (githubMissedDeliveries).

/**
 * When something happened, for comparing it with other news: when we heard, as long as that was within a minute, since
 * GitHub's times are whole seconds and news of one moment is best kept in the order it came. News later than that is
 * dated by GitHub, a minute on, so what was heard promptly right after it still counts as part of it.
 */
export const madeAt = (happened: number, heard: number): number => Math.min(heard, happened + 60_000);

/** When an event's push or pull request change was made (`made_at`, kept only for late news). */
export const eventMadeAt = (event: { made_at?: number; created_at: number }): number => event.made_at ?? event.created_at;
