// What wakes a shepherd, as `cast pr shepherd` says it and checks it.

import { apiPost, isOlderBackendRefusal, type PublishDeps } from "./castApi.js";

export type WakeChoice = "work" | "everything";

const WORDS: Record<WakeChoice, string> = { work: "what needs work", everything: "everything" };

/** The choice as a person reads it. A server that sends none is an older one: it wakes on what needs work. */
export const wakesText = (wakes: string | null | undefined): string => WORDS[wakes === "everything" ? "everything" : "work"];

/**
 * What a shepherd wakes on, for its status lines. A trigger a person paused wakes nothing, whatever the choice says:
 * `show` names that state and the one-line status says only "paused". An older server sends no trigger status.
 */
export const wakesOnText = (shepherd: { wakes?: string | null; trigger_status?: string | null }): string =>
  shepherd.trigger_status === "paused" ? "nothing, its trigger is paused" : wakesText(shepherd.wakes);
export const wakesStatusText = (shepherd: { wakes?: string | null; trigger_status?: string | null }): string =>
  shepherd.trigger_status === "paused" ? "paused" : `wakes on ${wakesText(shepherd.wakes)}`;

/** What `on` adds when a choice was saved on a paused trigger: the choice changed, and still nothing wakes the session. */
export const PAUSED_NOTE = "its trigger is paused, so nothing wakes it. Run this again without --wake to resume it";

/** Who can wake a shepherd whose owner has no linked GitHub account, and how to change that. Null when anyone with a role can, or it is off. */
export const wakeLimit = (shepherd: { enabled?: boolean; owner_unlinked?: boolean } | null | undefined): string | null =>
  shepherd?.enabled && shepherd.owner_unlinked
    ? "teammates with a linked GitHub account only. Link GitHub in Settings > Accounts to let other reviewers wake it"
    : null;

/**
 * Did the server take the choice that was asked for? An older server drops an
 * option it does not know and still answers ok, so the answer is read, not
 * assumed. Null when it did, else what to tell the person.
 */
export function wakesNotTaken(requested: WakeChoice | undefined, shepherd: { wakes?: string | null } | undefined): string | null {
  if (!requested || shepherd?.wakes === requested) return null;
  return shepherd?.wakes == null
    ? `the server does not know --wake yet, so it still wakes on ${wakesText(undefined)}. Update the server and run this again`
    : `the server answered ${wakesText(shepherd.wakes)}, not ${wakesText(requested)}`;
}

/**
 * POST the shepherd request. A server whose validators do not know `wakes` refuses
 * the field outright: say so in words, and exit 1, instead of its validator dump.
 */
export async function postShepherd(deps: PublishDeps, body: Record<string, unknown>): Promise<any> {
  try {
    return await apiPost(deps, "/cli/pr/shepherd", body, { exitOnError: false });
  } catch (error) {
    const said = body.wakes && isOlderBackendRefusal(error, "wakes")
      ? `the server does not know --wake yet, so nothing was changed. Update the server and run this again`
      : `Error: ${String((error as Error)?.message ?? error)}`;
    console.error(said);
    process.exit(1);
  }
}
