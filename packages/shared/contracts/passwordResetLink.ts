// The link a password reset email carries: the server writes it, /reset-password
// reads it. The address and the one-time code sit in the fragment, which
// browsers never send to a server or in a Referer. The code must not be a
// `?code=` parameter: the auth client takes that for an OAuth return and spends it.

export type PasswordResetLink = { email: string; code: string };

export function passwordResetPath({ email, code }: PasswordResetLink): string {
  return `/reset-password#${new URLSearchParams({ email, token: code })}`;
}

/** What the fragment holds, or null when the link is incomplete. */
export function readPasswordResetLink(hash: string): PasswordResetLink | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const email = params.get("email");
  const code = params.get("token");
  return email && code ? { email, code } : null;
}
