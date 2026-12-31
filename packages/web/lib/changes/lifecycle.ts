// A change's stages, words and tones live in packages/shared/changeLifecycle (docs/architecture/changes.md CH5), so the
// server, the CLI and a public share say what the web and the phone say. This is that module under its web path.
export * from "@codecast/shared/changeLifecycle";
import { nowElapsed, type LifecycleNow } from "@codecast/shared/changeLifecycle";

/** Whether the now says how long it has lasted: a row or a card with room for one time then shows no other. */
export const nowTicks = (n: LifecycleNow) => n.since != null && nowElapsed(n, n.since) !== null;
