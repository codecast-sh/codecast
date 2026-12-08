import { useMemo, useRef, type DependencyList } from 'react';

/** useMemo that keeps its last value while `held`: a list off screen (the
 *  inbox under a conversation, the closed slide-out panel) skips the work its
 *  inputs ask for, and computes once when it shows again. Before its first
 *  value it computes regardless, so a held mount still draws something. */
export function useHeldMemo<T>(held: boolean, compute: () => T, deps: DependencyList): T {
  const last = useRef<{ value: T } | null>(null);
  return useMemo(() => {
    if (held && last.current) return last.current.value;
    const value = compute();
    last.current = { value };
    return value;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `deps` are the caller's
  }, [held, ...deps]);
}
