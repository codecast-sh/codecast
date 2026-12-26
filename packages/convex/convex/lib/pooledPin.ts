/** Whether a pin names a pooled copy its machine's fleet store does not carry. A pooled copy runs only on that store, so
 *  the resume lands on the store's account: the pin goes, and the row names no account the session is not on. */
export function pooledPinOffStore(
  pin: string | null | undefined,
  accounts: { fleet_store?: boolean; profiles: ReadonlyArray<{ name: string; pool_share_id?: string }> } | null | undefined,
  carried: string | undefined,
): boolean {
  return !!pin && accounts?.fleet_store === true && pin !== carried && accounts.profiles.some((p) => p.name === pin && !!p.pool_share_id);
}
