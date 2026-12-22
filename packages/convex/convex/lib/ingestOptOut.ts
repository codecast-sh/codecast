// The ingest door's half of a person's telemetry opt-out (lib/telemetryOptOut.ts). The door is keyed by a source,
// not by a person, so the only person it can name is the one an error or a recording carries (`user.id`, the Convex
// user id the web signs the sink in with). Everything else in a batch (a log line, a check, an event) names nobody
// and stays. The chunks of a recording are signed by replay id alone, so a refused manifest also clears what the
// recording already left (lib/replayWrites.ts dropOptedOutReplay), and the stub it leaves is what refuses the
// chunks that follow.
import type { IngestItem } from "@codecast/shared/contracts/ingest";
import type { Doc } from "../_generated/dataModel";
import { optedOutAmong } from "./telemetryOptOut";
import { dropOptedOutReplay } from "./replayWrites";

type Ctx = Parameters<typeof optedOutAmong>[0] & Parameters<typeof dropOptedOutReplay>[0];

const userIdOf = (item: IngestItem): string | undefined => (item.type === "error" || item.type === "replay" ? item.user?.id : undefined);

/** The batch without the errors and recordings of people who opted out, whose recordings are cleared from the store. */
export async function withoutOptedOut(ctx: Ctx, source: Doc<"event_sources">, items: IngestItem[], now: number): Promise<IngestItem[]> {
  const out = await optedOutAmong(ctx, items.map(userIdOf));
  if (!out.size) return items;
  const kept: IngestItem[] = [];
  for (const item of items) {
    if (!out.has(userIdOf(item) ?? "")) kept.push(item);
    else if (item.type === "replay") await dropOptedOutReplay(ctx, source, item.replay_id, now, item.user?.id);
  }
  return kept;
}
