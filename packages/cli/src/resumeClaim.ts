/**
 * One resume's hold on its session. A resume that outlives the in-flight guard
 * is taken for dead and a later one takes over, so two can be running at once
 * on a loaded machine. These rules leave one of them launching the agent.
 */
export type ResumeClaim = {
  /** The other resume that holds the session now, while it runs. */
  successor(): Promise<boolean> | undefined;
  /** Hold the session, whoever held it, and keep the guard from expiring until release(). */
  take(): void;
  /** Keep the guard from expiring while this resume still holds the session. */
  hold(): void;
  /** Stop renewing: the guard's clock runs from here. */
  release(): void;
};

export function resumeClaim(
  sessionId: string,
  inFlight: Map<string, Promise<boolean>>,
  startedAt: Map<string, number>,
  own: () => Promise<boolean>,
  touchMs: () => number,
): ResumeClaim {
  let timer: ReturnType<typeof setInterval> | undefined;
  const touch = () => { if (inFlight.get(sessionId) === own()) startedAt.set(sessionId, Date.now()); };
  const release = () => { if (timer) { clearInterval(timer); timer = undefined; touch(); } };
  const hold = () => { release(); touch(); timer = setInterval(touch, touchMs()); };
  return {
    successor: () => { const current = inFlight.get(sessionId); return current === own() ? undefined : current; },
    take: () => { inFlight.set(sessionId, own()); hold(); },
    hold,
    release,
  };
}

/** Test seam: stalls a resume on either side of its last look. */
export const resumeStallsForTests: { beforeLook?: () => Promise<void>; afterLook?: () => Promise<void> } = {};

/**
 * The last look for a live agent before a resume launches one. When a later
 * resume has taken over, this one waits for it and looks again, so it reuses
 * that agent and its message still lands. When nothing is live and nobody else
 * is at it, it takes the claim in the same step, so no later resume can take
 * over between the look and the launch. Without both, a moved session ended up
 * with two agents, in panes of different names (2026-12-26).
 */
export async function lookThenClaim<T>(probe: () => Promise<T>, isLive: (found: T) => boolean, claim?: ResumeClaim): Promise<T> {
  await resumeStallsForTests.beforeLook?.();
  let waited: Promise<boolean> | undefined;
  for (;;) {
    const before = claim?.successor();
    const found = await probe();
    if (isLive(found)) return found;
    const other = claim?.successor() ?? before;
    if (!other || other === waited) {
      claim?.take();
      await resumeStallsForTests.afterLook?.();
      return found;
    }
    await other.catch(() => false);
    waited = other;
  }
}
