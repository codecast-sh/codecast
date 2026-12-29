// What a Codex sign-in over a credential already on the machine ends, as the
// review's data (SwitchLedger). Codex's sign-in first ends the login in use,
// on every machine that has a copy of it, so it is never one bare press. The
// phone reads this file too, so its imports stay relative.
import type { SwitchLedger } from "./ConsequentialSwitch";

/** Where the person finishes the sign-in: in the machine's own browser, or here with a code. */
export type CodexSignInPlace = "there" | "code";
const PLACES: Record<CodexSignInPlace, string> = { there: "In its browser", code: "Here, with a code" };

export function codexSignInPlaceOf(option: string): CodexSignInPlace {
  return option === PLACES.there ? "there" : "code";
}

/** `replaces`: what the machine's Codex runs on now. `place`: set when the person may choose where to finish it. */
export function codexSignInLedger(r: { machine: string; account?: string; replaces: "login" | "api_key"; place?: CodexSignInPlace }): SwitchLedger {
  const pick = r.place ? { pick: { k: "Sign in", options: [PLACES.there, PLACES.code], value: PLACES[r.place] } } : {};
  if (r.replaces === "api_key") {
    return {
      name: "Sign in to Codex",
      subject: r.machine,
      shift: ["API key", "ChatGPT plan"],
      figures: [],
      rows: [
        { k: "Codex there", v: "Runs on your ChatGPT plan", tone: "warn" },
        { k: "API key", v: "No longer used by it" },
        { k: "Undo", v: "Sign in with the key again" },
      ],
      confirm: "Move it and sign in",
      keep: "Keep the API key",
      ...pick,
    };
  }
  return {
    name: "Sign in to Codex again",
    subject: r.account ? `${r.machine} · ${r.account}` : r.machine,
    shift: null,
    alert: "Ends the login in use",
    figures: [],
    rows: [
      { k: "Ends on", v: "Every machine that has it", tone: "warn" },
      { k: "Each of them", v: "Needs the new login" },
      { k: "Undo", v: "None" },
    ],
    confirm: "End it and sign in",
    keep: "Keep this login",
    ...pick,
  };
}
