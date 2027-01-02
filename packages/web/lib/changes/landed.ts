// When a change reached main, apart from the list's model so that what the model reads can read it too. Pure.
import type { RepoChange } from "../../hooks/useChangesOf";

/** When a change reached main; null for one that has not. */
export const landedAt = (c: RepoChange): number | null => (c.facts.land?.state === "landed" ? c.record?.landed_at ?? c.facts.land.at ?? c.updated_at : null);
