/**
 * What telemetry may know about a signed-in person. A person who hides their address
 * is identified by id, GitHub login and name only: the address never leaves the
 * device for PostHog, Sentry or the codecast error sink, and a name that is itself
 * the address goes with it.
 */
export function identifyTraits(user: {
  email?: string | null;
  name?: string | null;
  github_username?: string | null;
  hide_email?: boolean | null;
}): Record<string, string> {
  const hidden = user.hide_email === true;
  const name = user.name && !(hidden && user.email && user.name.trim().toLowerCase() === user.email.trim().toLowerCase()) ? user.name : undefined;
  return {
    ...(user.email && !hidden ? { email: user.email } : {}),
    ...(name ? { name } : {}),
    ...(user.github_username ? { github_username: user.github_username } : {}),
  };
}
