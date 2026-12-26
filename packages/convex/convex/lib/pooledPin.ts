/** Whether a pin names a pooled copy its machine is not running on (`runsOn`: fleetAccount's profile). A pooled copy runs
 *  only on the machine's fleet store, so the resume lands on whatever the store carries, or on the machine's own login
 *  when the store is empty or lapsed: the pin goes, and the row names no account the session is not on. */
export function pooledPinOffStore(
  pin: string | null | undefined,
  profiles: ReadonlyArray<{ name: string; pool_share_id?: string }> | null | undefined,
  runsOn: string | undefined,
): boolean {
  return !!pin && pin !== runsOn && !!profiles?.some((p) => p.name === pin && !!p.pool_share_id);
}
