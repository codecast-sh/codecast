// When a shared change moved, and the stage each time belongs to (docs/architecture/changes.md CH14): the public page
// draws them on the track, and the link's card says the last. Pure: the web server reads it for the card.
import { sentence } from "@codecast/shared/changeLifecycle";
import type { SharedCodeChange } from "@codecast/shared/contracts/codeChange";

/** `label`: what happened, a word that starts a line. An end is called what the change's own now calls it. */
export type SharedMoment = { label: string; stage: string; at: number };

/** In the order they happen. A landing outranks a drop. */
export function sharedMoments(c: Pick<SharedCodeChange, "created_at" | "started_at" | "landed_at" | "closed_at" | "reverted_at" | "live_at" | "stopped_at" | "now">): SharedMoment[] {
  const out: SharedMoment[] = [c.started_at ? { label: "Started", stage: "work", at: c.started_at } : { label: "Created", stage: "work", at: c.created_at }];
  if (c.landed_at) out.push({ label: "Landed", stage: "land", at: c.landed_at });
  if (c.live_at) out.push({ label: "Live", stage: "live", at: c.live_at });
  const ended = (at: number) => out.push({ label: sentence(c.now.word), stage: c.now.stage, at });
  if (c.reverted_at) out.push({ label: "Reverted", stage: c.now.stage, at: c.reverted_at });
  else if (c.closed_at && !c.landed_at && c.now.state === "stopped") ended(c.closed_at);
  else if (c.stopped_at) ended(c.stopped_at);
  return out;
}
