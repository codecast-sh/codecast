// Replacing a secret without reconnecting. While <NAME>_PREVIOUS is set beside
// <NAME>, what was stored or signed under the previous secret is still read and
// accepted. Nothing is written, signed or sent to a provider under it. The
// steps are in docs/architecture/vault.md "Replacing an app's secret".

/** The previous secret, when one is set and differs from the current one. Null without a current one: a missing setting stays a refusal. */
export function previousSecret(name: string): string | null {
  const current = process.env[name];
  const previous = process.env[`${name}_PREVIOUS`];
  return current && previous && previous !== current ? previous : null;
}

/** What `read` finds under the current secret, else under the previous one. */
export async function readUnder<T>(name: string, read: (secret: string) => Promise<T | null>): Promise<T | null> {
  const current = process.env[name];
  if (!current) return null;
  const found = await read(current);
  if (found !== null) return found;
  const previous = previousSecret(name);
  return previous ? await read(previous) : null;
}
