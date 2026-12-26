// How long a shepherd wake keeps trying while the session is mid-run.
//
// A run can last as long as the trigger's own limit, so the retries have to
// outlast it: a comment that arrives two minutes into a long run still has to
// reach the session when the run ends. The waits grow to a ceiling and then
// stay there, so a run that ends is noticed within one ceiling.

export const SHEPHERD_MAX_RUNTIME_MS = 30 * 60 * 1000;
export const MAX_WAKE_RETRIES = 20;

/** A wake starts a chain with this short wait, so events that come close together go out as one message. */
export const BATCH_FIRST_WAIT_MS = 30 * 1000;
/** A review's webhook can beat the stamp codecast leaves when it hands the review to the session itself: its wake waits this long and stands down on finding it. */
export const DIRECT_DELIVERY_GRACE_MS = 20 * 1000;
/** A trigger handed a message and not yet picked up counts as a run going for this long. */
export const PICKUP_GRACE_MS = 3 * 60 * 1000;

/** After its tries, a wake kept waiting by another pull request's run looks again this often. */
export const ELSEWHERE_WAIT_MS = 15 * 60 * 1000;

const FIRST_WAIT_MS = 20 * 1000;
const WAIT_CEILING_MS = 120 * 1000;

/** The wait before retry `attempt + 1`, given that `attempt` just found the run still going. */
export const wakeRetryDelay = (attempt: number): number => Math.min(FIRST_WAIT_MS * 2 ** attempt, WAIT_CEILING_MS);

/**
 * How long a chain waits before looking again at a message nobody has picked up: a quarter of the message's age, between
 * two minutes and a quarter of an hour. A machine that is gone is asked about ever less often, and never given up on.
 */
export const pickupWait = (age: number): number => Math.min(15 * 60 * 1000, Math.max(WAIT_CEILING_MS, age / 4));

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
