/**
 * Waits until `ready` holds or `ms` pass, and says whether it held. Use it
 * before asserting that something happened: a loaded runner can be slower than
 * any fixed sleep.
 */
export async function until(ready: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (!ready() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  return ready();
}
