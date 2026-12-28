// Where a sign-in whose account is gone is sent (components/EndedSignIn).
// Connecting an existing account removes the empty one, so the window that did
// it says what happened on the login page; any other window only signs out.
let connecting = false;

/** This window asked to connect an account: `false` once the server refused. */
export function noteConnecting(on: boolean): void {
  connecting = on;
}

export function endedSignInHref(): string {
  return connecting ? "/login?reason=connected" : "/login";
}
