// The ingest door's half of a person's telemetry opt-out (lib/telemetryOptOut.ts). The door is keyed by a source,
// not by a person, so the only person it can name is the one an error or a recording carries (`user.id`, the Convex
// user id the web signs the sink in with). Everything else in a batch (a log line, a check, an event) names nobody
// and stays. The chunks of a recording are signed by replay id alone, so a recording whose manifest was refused here
// is stopped at the recorder (the clients), not by the server.
import type { IngestItem } from "@codecast/shared/contracts/ingest";
import { optedOutAmong } from "./telemetryOptOut";

type Ctx = Parameters<typeof optedOutAmong>[0];

const userIdOf = (item: IngestItem): string | undefined => (item.type === "error" || item.type === "replay" ? item.user?.id : undefined);

/** The batch without the errors and recordings of people who opted out. */
export async function withoutOptedOut(ctx: Ctx, items: IngestItem[]): Promise<IngestItem[]> {
  const out = await optedOutAmong(ctx, items.map(userIdOf));
  return out.size ? items.filter((i) => !out.has(userIdOf(i) ?? "")) : items;
}
