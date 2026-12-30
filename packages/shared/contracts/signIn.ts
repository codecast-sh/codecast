/** What a sign-in answers while the key service that signs tokens is away: the text a ConvexError carries, shown as it is. */
export const SIGN_IN_UNAVAILABLE = "Signing in is not working right now. Try again in a few minutes.";

/** That sentence when `error` is this one, else null, for a form that would otherwise blame the password or the code. */
export const signInUnavailable = (error: unknown): string | null =>
  (error as { data?: unknown } | null)?.data === SIGN_IN_UNAVAILABLE ? SIGN_IN_UNAVAILABLE : null;
