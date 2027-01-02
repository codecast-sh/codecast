// What a reference to a change may say of where it stands (docs/architecture/changes.md CH4, CH13): a pill in a sentence,
// a row a search found. The five-stage track is drawn from the change's own read. A record with nothing read beside it
// says only how the change ended, so it gets one glyph and no track: never "unknown", which is for what nobody can say.
// Pure, relative imports only: the phone reads it too.
import { lifecycleSettled, storedVehicle, type ChangeRunReader, type ChangeVehicle, type Lifecycle } from "@codecast/shared/changeLifecycle";
import { changeRefOf } from "@codecast/shared/contracts/codeChange";
import { codeChangeLifecycle, codeChangeOpen, settledCodeChange, type CodeChangeView } from "./record";

/** `track`: every stage is known, or known not to be. `end`: only that it landed, went back or closed. */
export type ChangeReference = { draws: "track" | "end"; lifecycle: Lifecycle };

/**
 * `current`: some reader keeps the change's own read live, or is about to. Without one, what that read said of a run, a
 * card or a deploy is as old as the page that asked, and is left out (settledCodeChange).
 */
export function changeReference(change: CodeChangeView, reader: ChangeRunReader = {}, current = true): ChangeReference | null {
  const held = current ? change : settledCodeChange(change);
  if (held.runs === undefined && codeChangeOpen(held)) return null;
  const lifecycle = codeChangeLifecycle(held, reader);
  return lifecycle && { draws: held.runs === undefined ? "end" : "track", lifecycle };
}

/** Over, whoever looks: its name steps back in a sentence. */
export const changeOver = (change: CodeChangeView): boolean => {
  const at = changeReference(change);
  return !!at && lifecycleSettled(at.lifecycle);
};

/** On main, by the record alone: nothing read says whether it is out. */
export const onlyLanded = (at: ChangeReference): boolean => at.draws === "end" && at.lifecycle.now.state === "unknown";

/** The branch, pull request or commit its code is on; nothing for a change that has none yet. */
export function changeVehicle(change: CodeChangeView): ChangeVehicle | null {
  const v = storedVehicle(change, change.writers);
  return v.kind === "branch" && v.name === change.short_id ? null : v;
}

/** The change an in-app path opens, or null. */
export const changeOfPath = (href: string): string | null => changeRefOf(/^\/changes\/([^/?#]+)\/?(?:[?#].*)?$/.exec(href)?.[1]);
