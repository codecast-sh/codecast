// What a server answers a daemon's Vault poll with, for tests: digests of made-up values.
import { digestKey, newDigestSalt, redactionDigests } from "@codecast/shared/contracts/valueDigest";

export function digestFeed(version: string, values: Array<{ name: string; value: string }>) {
  const salt = newDigestSalt();
  const key = digestKey(salt);
  return { version, salt, digests: values.map(({ name, value }) => ({ name, value: redactionDigests(value, key) })) };
}
