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
