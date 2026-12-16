// How the daemon's sync answers the server refusing it: the write budget
// (WriteBudgetBackoff) and a rejected api token (tokenGatedFetch).

// ---- The write budget --------------------------------------------------------
// The Convex deployment caps bytes written per second across every caller.
// When a whole fleet of daemons catches up at once (v1.1.219, 2026-11-11: a
// validator fix let every daemon upload its backlog of Codex subagent threads
// within a minute of the release, 150 MB a minute of addMessages), the cap
// refuses writes for everyone: heartbeats, delivery claims and new messages
// alike, about 1,500 refusals in six minutes. Each daemon kept sending at its
// usual pace, so the refusals did nothing to drain the overload.
//
// A refusal now pauses this daemon's bulk sync (the throttled paths in
// SyncService). Writes that skip the throttle (heartbeats, delivery state) keep
// going, so the budget left goes to them. The pause grows while refusals keep
// coming and is jittered, so daemons refused in the same second do not all
// return in the same second.

const BASE_MS = 2_000;
const MAX_MS = 30_000;
// A refusal this long after the previous one starts a fresh streak.
const STREAK_RESET_MS = 60_000;

export function isWriteBudgetRefusal(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return message.includes("Too many writes per second");
}

export class WriteBudgetBackoff {
  private pausedUntil = 0;
  private streak = 0;
  private lastRefusalAt = -Infinity;

  constructor(private readonly random: () => number = Math.random) {}

  /** Record a refusal; returns how long bulk sync now pauses. */
  refused(now = Date.now()): number {
    this.streak = now - this.lastRefusalAt > STREAK_RESET_MS ? 1 : this.streak + 1;
    this.lastRefusalAt = now;
    const ceiling = Math.min(MAX_MS, BASE_MS * 2 ** (this.streak - 1));
    const delay = Math.round(ceiling * (0.5 + 0.5 * this.random()));
    this.pausedUntil = Math.max(this.pausedUntil, now + delay);
    return this.pausedUntil - now;
  }

  /** Milliseconds bulk sync must still wait, 0 when not paused. */
  waitMs(now = Date.now()): number {
    return Math.max(0, this.pausedUntil - now);
  }
}

// ---- A refused api token -------------------------------------------------
// How SyncService recognises and stops on a refused token; syncService
// re-exports this part.

export class AuthExpiredError extends Error {
  constructor(message: string = "Authentication token expired") {
    super(message);
    this.name = "AuthExpiredError";
  }
}

/**
 * Is this the server refusing the daemon's token? A function's own throw
 * reaches the client as "[Request ID: x] Server Error\nUncaught Error: <its
 * message>", so the request id and "Server Error" are on every refusal too;
 * the transient checks look only at the function's message when there is one.
 */
export function isAuthError(error: any): boolean {
  const full = (error?.message || String(error)).toLowerCase();
  const uncaught = /uncaught (?:convex)?error: ([^\n]*)/.exec(full);
  const message = uncaught ? uncaught[1] : full;

  // Skip transient server errors - these are NOT auth errors
  if (
    (!uncaught && (message.includes("server error") || message.includes("request id:"))) ||
    message.includes("optimisticconcurrencycontrolfailure") ||
    message.includes("rate limit") ||
    message.includes("timeout") ||
    message.includes("network") ||
    message.includes("econnrefused") ||
    message.includes("econnreset")
  ) {
    return false;
  }

  // Only match definitive auth errors, not generic "unauthorized"
  return (
    message.includes("invalid token") ||
    message.includes("invalid api token") ||
    message.includes("token is bound to a different machine") ||
    message.includes("token expired") ||
    message.includes("token not found") ||
    message.includes("authentication failed") ||
    (message.includes("auth") && message.includes("expired"))
  );
}

/**
 * How the daemon tells SyncService about its token. `rejected` hears every
 * refusal the server sends, whoever made the call and whether or not it
 * swallows the error; `blocked` answers true once the token is marked
 * rejected, and then no call reaches the server until it answers false again.
 */
export interface TokenRejectionHooks {
  rejected(): void;
  blocked(): boolean;
}

/**
 * The fetch every query, mutation and action of SyncService's client goes
 * through, so this is where a rejected token stops the daemon calling the
 * server: the loops that sync transcripts, upload logs and poll pending
 * messages each keep their own retry timer and would otherwise call on,
 * refused, forever.
 */
export function tokenGatedFetch(base: typeof fetch, hooks: () => TokenRejectionHooks | null): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (hooks()?.blocked()) throw new AuthExpiredError("API token rejected; server calls paused until `cast auth`");
    const response = await base(input, init);
    // 560 is a function that threw (convex/browser STATUS_CODE_UDF_FAILED);
    // its body names the error, which the caller may never look at.
    const h = hooks();
    if (response.status === 560 && h) {
      const errorMessage = await response.clone().json().then((b: any) => b?.errorMessage, () => undefined);
      if (typeof errorMessage === "string" && isAuthError(errorMessage)) h.rejected();
    }
    return response;
  }) as typeof fetch;
}
