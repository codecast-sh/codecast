import { useMemo, useRef } from "react";
import { knownPullRequestIds, type transcriptGitOutcomes } from "../lib/gitToolOutcome";

type Args = Parameters<typeof knownPullRequestIds>;

/**
 * The pull request numbers a transcript may link. Same members, same set: a
 * streamed message that named no new pull request keeps the context value, so
 * every markdown block that reads it does not re-render.
 */
export function useKnownPullRequestIds(
  repository: Args[0],
  messages: Args[1],
  own: Args[2],
  linked: Args[2],
  outcomes: ReturnType<typeof transcriptGitOutcomes>,
): ReturnType<typeof knownPullRequestIds> {
  const raw = useMemo(
    () => knownPullRequestIds(repository, messages, [...own, ...linked], outcomes.prRefs),
    [repository, messages, own, linked, outcomes],
  );
  const kept = useRef(raw);
  if (kept.current !== raw && (kept.current.size !== raw.size || [...raw].some((id) => !kept.current.has(id)))) kept.current = raw;
  return kept.current;
}
