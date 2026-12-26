// What wakes a shepherd, as `cast pr shepherd` says it and checks it.

import { apiPost, isOlderBackendRefusal, type PublishDeps } from "./castApi.js";

export type WakeChoice = "work" | "everything";

const WORDS: Record<WakeChoice, string> = { work: "what needs work", everything: "everything" };

/** The choice as a person reads it. A server that sends none is an older one: it wakes on what needs work. */
export const wakesText = (wakes: string | null | undefined): string => WORDS[wakes === "everything" ? "everything" : "work"];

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
