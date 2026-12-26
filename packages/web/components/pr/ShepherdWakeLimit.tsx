import Link from "next/link";

export type ShepherdWakeLimits = { owner_unlinked?: true; mine?: boolean; paused?: true };

/**
 * Why reviewers can comment and the shepherd stays quiet: its owner has no linked GitHub account, so the session's own
 * words cannot be told from anyone else's, and only teammates with a linked one wake it (convex lib/prWakeAuthor).
 * The owner gets the way to end it.
 */
export function ShepherdWakeLimit({ limits }: { limits?: ShepherdWakeLimits | null }) {
  if (!limits?.owner_unlinked) return null;
  const why = "Only teammates with a linked GitHub account wake this session.";
  return limits.mine ? (
    <Link href="/settings/accounts" title={why} className="rounded-full px-2 py-0.5 text-sol-yellow hover:bg-sol-yellow/10 transition-colors">
      Link GitHub to let other reviewers wake it
    </Link>
  ) : (
    <span title={`${why} Other reviewers will once its owner links GitHub.`} className="px-2 py-0.5 text-sol-text-dim">Only teammates wake it</span>
  );
}
