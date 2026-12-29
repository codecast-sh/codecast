/** Which machine `cast hosts sync` previews for, settled before anything is woken, dialed or read. */

import { hostReservations, readHosts, type CloudHost } from "../browser/cloudHost.js";
import { copiesToEntry } from "../remote/recordsHost.js";

/**
 * With a machine named: that one, or why it takes no home mirror. With none: the first aws machine that takes one,
 * whose home the preview is built for; none when there is no such machine.
 */
export async function syncChoice(asked: CloudHost | undefined, rows?: Parameters<typeof hostReservations>[0]): Promise<{ preview?: CloudHost } | { refused: string }> {
  const hosts = (await hostReservations(rows, Date.now(), asked ? [asked] : readHosts().filter((h) => h.provider === "aws"))).map((r) => r.host);
  if (!asked) return { preview: hosts.find((h) => copiesToEntry(h).home) };
  const { home, why } = copiesToEntry(hosts[0] ?? asked);
  return home ? { preview: asked } : { refused: `${asked.id} gets no instruction files or agent settings: ${why}` };
}
