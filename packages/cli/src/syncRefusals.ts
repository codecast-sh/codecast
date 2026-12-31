// How the daemon's sync client is wrapped: how it answers the server refusing
// it (the write budget, WriteBudgetBackoff, and a rejected api token,
// tokenGatedFetch), and what it normalizes on the way out (remote addresses).
import { withNormalizedRemotes } from "@codecast/shared/contracts/remoteUrl";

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

/** Did a server function answer with an error of its own? Its writes were rolled back, where a call that got no answer may have landed. The write budget speaks for the deployment, not the function. */
export function isFunctionRefusal(message: string): boolean {
  return /\[Request ID: [^\]]*\] Server Error/.test(message) && !isWriteBudgetRefusal(message);
}

/** The doc a plan was saved as is deleted or archived: a person removed it, so nothing more is saved to it (planMode/versions.ts). */
export class PlanDocGoneError extends Error {
  constructor(message: string = "The plan's doc was deleted or archived") {
    super(message);
    this.name = "PlanDocGoneError";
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
  // A client certificate that cannot be used (clientCertNet.ts) is not the token: a server named auth.corp and "It expired on" would read as "auth ... expired", pausing every call until `cast auth`, which cannot help. Its text names the command that fixes it (the retry queue's CLIENT_CERT_FIX_COMMAND, held equal to it by clientCertNet.test.ts); this file imports nothing, so the text is repeated.
  if (error?.name === "ClientCertError" || full.includes("cast server cert set --server")) return false;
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
 * Puts a rejected token's gate on a ConvexHttpClient, so every query, mutation
 * and action SyncService makes passes it: the loops that sync transcripts,
 * upload logs and poll pending messages each keep their own retry timer and
 * would otherwise call on, refused, forever.
 *
 * Its fetch refuses to call while the token is blocked. Its query, mutation
 * and action count each auth refusal they throw, before the caller (which may
 * swallow it) sees it. The count reads the thrown error, not the response:
 * hosted Convex answers a function that threw with HTTP 560, self-hosted prod
 * with 200, both carrying {status: "error"}, and the client throws for both.
 */
export function gateOnTokenRejection<C extends { query: any; mutation: any; action: any }>(
  makeClient: (transport: typeof fetch) => C,
  base: typeof fetch,
  hooks: () => TokenRejectionHooks | null,
): C {
  const client = makeClient((async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (hooks()?.blocked()) throw new AuthExpiredError("API token rejected; server calls paused until `cast auth`");
    return base(input, init);
  }) as typeof fetch);
  for (const method of ["query", "mutation", "action"] as const) {
    const call = client[method].bind(client);
    (client as any)[method] = async (...args: unknown[]) => {
      try {
        return await call(...args);
      } catch (err) {
        if (!(err instanceof AuthExpiredError) && isAuthError(err)) hooks()?.rejected();
        throw err;
      }
    };
  }
  return client;
}

// ---- Remote addresses ---------------------------------------------------------

/**
 * The client with every call's remote-address fields (git_remote_url,
 * remote_url) normalized before they leave the machine: `git remote get-url
 * origin` reports a URL's userinfo as the clone was made, and what the server
 * stores about a session is read by everyone it is shared with.
 */
export function withNormalizedOutgoingRemotes<C extends { query: any; mutation: any; action: any }>(client: C): C {
  for (const method of ["query", "mutation", "action"] as const) {
    const call = client[method].bind(client);
    (client as any)[method] = (name: unknown, args?: unknown, ...rest: unknown[]) => call(name, withNormalizedRemotes(args), ...rest);
  }
  return client;
}
