// A window whose sign-in the server has ended finds out within seconds.
//
// A password reset, a sign-out elsewhere or a removed session ends a sign-in
// on the server at once, and every call from it is then answered as from
// nobody. The access token itself still verifies, so Convex goes on reporting
// "authenticated" and nothing asks for a new one until its scheduled refresh,
// days away: the window stayed on screen while every send in it failed.
//
// So an answer that says "you are not signed in", to a client the server had
// confirmed, asks the auth library for one renewal. Only the answer to that
// renewal decides anything:
//   • new tokens: the socket is given them, and what was refused is sent again
//     (onSignInRenewed);
//   • no tokens: the sign-in is over, and the library signs the window out;
//   • no answer (offline, an overloaded server): nobody is signed out, and the
//     renewal is tried again.
// A refusal of one thing (FORBIDDEN, not found) never starts one, and neither
// does anything said to a guest, who was never confirmed.
//
// One renewal at a time per window; windows of one browser queue on the auth
// library's own lock and read the token the one before them stored. A server
// that calls a live sign-in signed out would otherwise be asked for ever, so
// each renewal soon after the last waits twice as long, up to MAX_GAP_MS.
//
// The phone installs this too (packages/mobile/lib/convex.ts): no browser API here.

type FetchToken = (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;
type QueryResult = { success: boolean; value?: unknown; errorMessage?: string; errorData?: unknown } | undefined;
type Transition = { queries: Array<{ token: string; modification: { kind: string; result?: QueryResult } }> };
type RenewableClient = {
  setAuth: (fetchToken: FetchToken, onChange?: (isAuthenticated: boolean) => void) => void;
  clearAuth: () => void;
  mutation: (...args: any[]) => Promise<any>;
  action: (...args: any[]) => Promise<any>;
};

export const MIN_GAP_MS = 5_000;
export const MAX_GAP_MS = 5 * 60_000;

/** Whether the server said, by this error, that the caller is nobody. A handler says so with a code, or, in the older
 *  modules, with bare words. "Unauthorized" alone is not it: some handlers mean "not yours" by that. */
export function saysSignedOut(error: unknown): boolean {
  let data = (error as { data?: unknown; errorData?: unknown } | null)?.data ?? (error as { errorData?: unknown } | null)?.errorData;
  if (typeof data === "string") { try { data = JSON.parse(data); } catch { /* a plain message, not a code */ } }
  const code = (data as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "string") return code === "UNAUTHENTICATED";
  const message = String((error as { message?: unknown; errorMessage?: unknown } | null)?.message ?? (error as { errorMessage?: unknown } | null)?.errorMessage ?? "");
  return /"code":"UNAUTHENTICATED"|Uncaught (?:Convex)?Error: (?:Not authenticated|Authentication required|Not signed in)\b/.test(message);
}

// The one query every window holds that answers a stranger with null instead of an error. Its token is the client's
// serialized { udfPath, args }.
const WHO_AM_I = /"udfPath":"users(?:\.js)?:getCurrentUser"/;

const renewed = new Set<() => void>();
/** Called when a renewal went through: the server knows this window again. */
export function onSignInRenewed(listener: () => void): () => void {
  renewed.add(listener);
  return () => { renewed.delete(listener); };
}

type Outcome = "renewed" | "ended";
let waiting: Array<(outcome: Outcome) => void> = [];
let asked = false;
/** How the renewal in progress (or about to start) ends, or null when there is none. For work that was refused for want
 *  of a sign-in and can wait. */
export function signInOutcome(): Promise<Outcome | null> {
  return asked ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(null);
}
function settle(outcome: Outcome) {
  asked = false;
  const told = waiting;
  waiting = [];
  for (const resolve of told) resolve(outcome);
}

const installed = new WeakSet<object>();

/** Watch a Convex client's answers and renew its sign-in when they say it is gone. Once per client. */
export function installSignInRenewal<C extends object>(target: C, opts: {
  /** The client goes on by itself after a renewal lost in transit (lib/authRefreshRetry), so nothing is timed here. */
  clientRetries?: boolean;
  now?: () => number;
} = {}): C {
  const now = opts.now ?? Date.now;
  if (installed.has(target)) return target;
  installed.add(target);
  const client = target as unknown as RenewableClient;
  const setAuth = client.setAuth.bind(client);
  const clearAuth = client.clearAuth.bind(client);
  const mutation = client.mutation.bind(client);
  const action = client.action.bind(client);

  let auth: { fetchToken: FetchToken; onChange?: (isAuthenticated: boolean) => void } | null = null;
  let confirmed = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let gap = 0;
  let lastEnd = -Infinity;
  let watching = false;

  const reset = () => {
    confirmed = false;
    running = false;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const connect = (owner: NonNullable<typeof auth>, fetchToken: FetchToken) => setAuth(fetchToken, (isAuthenticated) => {
    if (auth !== owner) return;
    confirmed = isAuthenticated;
    // Auth given again mid-renewal (a sign-in, a remount) ends that renewal, and this is its answer.
    if (asked && !running && !timer) settle(isAuthenticated ? "renewed" : "ended");
    owner.onChange?.(isAuthenticated);
  });

  // Giving the client its auth again makes it present the token it has and then force a renewal, which is the only
  // way it takes a new token between scheduled refreshes.
  const renew = () => {
    const owner = auth;
    if (!owner) return;
    running = true;
    let before: string | null | undefined;
    connect(owner, async (args) => {
      try {
        const token = await owner.fetchToken(args);
        if (auth !== owner) return token;
        if (!args.forceRefreshToken) before = token;
        else if (running) answered(owner, token, before);
        return token;
      } catch (error) {
        if (auth === owner) running = false;
        throw error;
      }
    });
  };

  const answered = (owner: NonNullable<typeof auth>, token: string | null | undefined, before: string | null | undefined) => {
    // The library hands back the token it had when no answer came.
    if (token != null && token === before) {
      if (opts.clientRetries) return;
      running = false;
      lastEnd = now();
      ask();
      return;
    }
    running = false;
    lastEnd = now();
    if (token == null) return settle("ended");
    // The client hands the socket the new token once this returns.
    setTimeout(() => {
      if (auth !== owner) return;
      settle("renewed");
      for (const listener of [...renewed]) listener();
    }, 0);
  };

  const ask = () => {
    if (!auth || running || timer) return;
    asked = true;
    const since = now() - lastEnd;
    if (since > MAX_GAP_MS * 2) gap = 0;
    const wait = Math.max(0, gap - since);
    gap = Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, gap * 2));
    if (wait === 0) return renew();
    timer = setTimeout(() => { timer = null; renew(); }, wait);
  };

  const heard = (error: unknown) => { if (confirmed && saysSignedOut(error)) ask(); };
  const watch = () => {
    if (watching) return;
    const sync = (client as unknown as { sync?: { addOnTransitionHandler?: (fn: (t: Transition) => void) => unknown } }).sync;
    if (!sync?.addOnTransitionHandler) return;
    watching = true;
    sync.addOnTransitionHandler((transition) => {
      if (!confirmed) return;
      for (const { token, modification } of transition.queries) {
        const result = modification.result;
        if (result === undefined) continue;
        if (result.success ? result.value === null && WHO_AM_I.test(token) : saysSignedOut(result)) return ask();
      }
    });
  };

  client.setAuth = (fetchToken, onChange) => {
    reset();
    watch();
    const owner = (auth = { fetchToken, onChange });
    connect(owner, fetchToken);
  };
  client.clearAuth = () => {
    reset();
    auth = null;
    settle("ended");
    clearAuth();
  };
  const watched = (call: (...args: any[]) => Promise<any>) => (...args: any[]) => {
    const answer = call(...args);
    answer.catch(heard);
    return answer;
  };
  client.mutation = watched(mutation);
  client.action = watched(action);
  return target;
}
