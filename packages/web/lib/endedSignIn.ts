// Where a sign-in whose account is gone is sent (components/EndedSignIn).
// Connecting an existing account removes the empty one, so the window that did
// it says so on the login page; any other window says the account is gone.
let connecting = false;
let leavingTo: string | null = null;

/** This window asked to connect an account: `false` once the server refused. */
export function noteConnecting(on: boolean): void {
  connecting = on;
}

/** Marks the window as leaving, and says where to. */
export function leaveEndedSignIn(): string {
  return (leavingTo = connecting ? "/login?reason=connected" : "/login?reason=account_gone");
}

/** Where a window being signed out for this goes. The auth gate sees the
 *  sign-out first and would open the marketing page (AuthGuard). */
export function endedSignInHref(): string | null {
  return leavingTo;
}
