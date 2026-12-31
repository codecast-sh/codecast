export const SIGN_IN_UNAVAILABLE = "Signing in is not working right now. Try again in a few minutes.";
export const PASSWORD_CHANGED = "Your password has changed. Sign in with your new password in a few minutes.";
export const EMAIL_VERIFIED = "Your email is verified. Sign in with your password in a few minutes.";
export const ACCOUNT_CREATED = "Your account is ready. Sign in with your password in a few minutes.";

/** Only these errors confirm a completed change. Never ask for the same code again. */
export function needsPasswordSignIn(message: unknown): message is typeof PASSWORD_CHANGED | typeof EMAIL_VERIFIED | typeof ACCOUNT_CREATED {
  return message === PASSWORD_CHANGED || message === EMAIL_VERIFIED || message === ACCOUNT_CREATED;
}

/** Show only known server messages in place of a generic password or code error. */
export function signInUnavailable(error: unknown): string | null {
  const data = (error as { data?: unknown } | null)?.data;
  return data === SIGN_IN_UNAVAILABLE || needsPasswordSignIn(data) ? data : null;
}
