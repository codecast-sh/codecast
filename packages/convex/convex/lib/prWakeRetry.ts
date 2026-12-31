// How long a shepherd wake keeps trying while the session is mid-run.
//
// A run can last as long as the trigger's own limit, so the retries have to
// outlast it: a comment that arrives two minutes into a long run still has to
// reach the session when the run ends. The waits grow to a ceiling and then
// stay there, so a run that ends is noticed within one ceiling.

export const SHEPHERD_MAX_RUNTIME_MS = 30 * 60 * 1000;
export const MAX_WAKE_RETRIES = 20;

const FIRST_WAIT_MS = 20 * 1000;
const WAIT_CEILING_MS = 120 * 1000;

/** The wait before retry `attempt + 1`, given that `attempt` just found the run still going. */
export const wakeRetryDelay = (attempt: number): number => Math.min(FIRST_WAIT_MS * 2 ** attempt, WAIT_CEILING_MS);

/** Everything the retries wait through, from the first one to the last. */
export const totalWakeWaitMs = (): number =>
  Array.from({ length: MAX_WAKE_RETRIES }, (_, attempt) => wakeRetryDelay(attempt)).reduce((a, b) => a + b, 0);

// Slack past the last retry's wait, for the time each try takes to run.
const CHAIN_SLACK_MS = 5 * 60 * 1000;

/**
 * The mark of a new retry chain: when it surely has ended, with a fraction no
 * other chain shares, so two chains started in the same millisecond (one
 * handed over, the next begun) still tell their retries apart.
 */
export const newChainMark = (now: number): number => now + totalWakeWaitMs() + CHAIN_SLACK_MS + Math.random();

/** Is the chain this mark names still within its time? */
export const chainLive = (mark: number | undefined, now: number): boolean => mark != null && now < mark;
