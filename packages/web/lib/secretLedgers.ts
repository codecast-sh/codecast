// The Vault's confirm ledgers (components/consequential): what each
// consequential press on a secret shows before it runs.
import type { SecretMeta, SecretVersionMeta } from "@codecast/shared/contracts/secrets";
import type { SwitchFigure, SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import { envVars } from "../components/secrets/vaultModel";
import { formatRelativeTime } from "./conversationFormat";

export type LedgerTeam = { name: string; people: number } | null;

/** Where a ledger's secret lives, the same on every confirm. */
const scopeSubject = (team: { name: string } | null) => (team ? `Team · ${team.name}` : "Only me");

/** Whose agents the press reaches, named by audience (a count here would read as agents), and what it does to them ("lose it", "switch to it"). */
const audienceFigure = (team: LedgerTeam, verb: string): SwitchFigure =>
  team
    ? { value: team.name, label: `${team.people} ${team.people === 1 ? "person's" : "people's"} agents ${verb}`, tone: "warn" }
    : { value: "Only you", label: `your agents ${verb}`, tone: "warn" };

const readsFigure = (row: SecretMeta): SwitchFigure => ({ value: String(row.use_count ?? 0), label: "agent reads so far" });

/** Delete, as the confirm shows it: who loses the secret, and what goes with it. */
export function deleteLedger(row: SecretMeta, team: LedgerTeam): SwitchLedger {
  const injects = envVars(row);
  return {
    name: `Delete ${row.name}`,
    subject: scopeSubject(team),
    shift: null,
    figures: [audienceFigure(team, "lose it"), readsFigure(row)],
    rows: [
      ...(injects.length ? [{ k: "Env vars", v: injects.join(" "), tone: "warn" as const }] : []),
      ...(row.sites?.length ? [{ k: "Sites", v: row.sites.join(", ") }] : []),
      { k: "Activity", v: "Kept, under its name" },
      { k: "To undo", v: "Add it again, with the value", tone: "warn" },
    ],
    confirm: `Delete ${row.name}`,
    keep: "Keep it",
  };
}

/** Turning Ask first off, as the confirm shows it: which agents then read the secret without a person saying yes. */
export function askFirstOffLedger(row: SecretMeta, team: LedgerTeam): SwitchLedger {
  return {
    name: "Turn off Ask first",
    subject: `${row.name} · ${scopeSubject(team)}`,
    shift: ["On", "Off"],
    figures: [audienceFigure(team, "read it unasked"), readsFigure(row)],
    rows: [
      { k: "Approval", v: "None, from the next read", tone: "warn" },
      { k: "Activity", v: "Every read still logged" },
      { k: "To undo", v: "Turn Ask first on" },
    ],
    confirm: "Turn off Ask first",
    keep: "Keep it on",
  };
}

/** Turning Passkey off, as the confirm shows it: reveals and approvals stop asking for a passkey. */
export function touchIdOffLedger(row: SecretMeta, team: LedgerTeam): SwitchLedger {
  return {
    name: "Turn off Passkey",
    subject: `${row.name} · ${scopeSubject(team)}`,
    shift: ["On", "Off"],
    figures: [],
    rows: [
      { k: "Reveal", v: "One press", tone: "warn" },
      ...(row.ask_first ? [{ k: "Approve", v: "One press", tone: "warn" as const }] : []),
      { k: "To undo", v: "Turn Passkey on" },
    ],
    confirm: "Turn off Passkey",
    keep: "Keep it on",
  };
}

/** Restore, as the confirm shows it: the value coming back, and where the current one goes. */
export function restoreLedger(row: SecretMeta, version: SecretVersionMeta, team: LedgerTeam): SwitchLedger {
  return {
    name: `Restore ${row.name}`,
    subject: scopeSubject(team),
    shift: null,
    figures: [
      { value: formatRelativeTime(version.rotated_at), label: "replaced" },
      ...(version.fingerprint ? [{ value: version.fingerprint, label: "value coming back" }] : []),
    ],
    rows: [
      ...(version.rotated_by_name ? [{ k: "Replaced by", v: version.rotated_by_name }] : []),
      { k: "Agents", v: "Read it from their next use", tone: "warn" as const },
      { k: "Current", v: "Kept 7 days" },
      { k: "To undo", v: "Restore the current value" },
    ],
    confirm: "Restore",
    keep: "Keep current",
  };
}

/** Rotate, as the confirm shows it: who reads the new value, and that the current one stays restorable. */
export function rotateLedger(row: SecretMeta, team: LedgerTeam): SwitchLedger {
  const injects = envVars(row);
  return {
    name: `Replace ${row.name}`,
    subject: scopeSubject(team),
    shift: null,
    figures: [audienceFigure(team, "switch to it"), readsFigure(row)],
    rows: [
      ...(injects.length ? [{ k: "Env vars", v: injects.join(" ") }] : []),
      { k: "From", v: "Each agent's next use", tone: "warn" },
      { k: "Current", v: "Kept 7 days under Previous" },
      { k: "To undo", v: "Restore the current value" },
    ],
    confirm: "Replace",
    keep: "Keep current",
  };
}

/** Declining a request, as the confirm shows it: the session that asked wakes told no value is coming. */
export function declineLedger(row: SecretMeta): SwitchLedger {
  return {
    name: `Decline ${row.name}`,
    subject: `Asked by ${row.requested_by_name ?? "an agent"}`,
    shift: null,
    figures: [],
    rows: [
      ...(row.request_why ? [{ k: "For", v: row.request_why }] : []),
      { k: "Its session", v: "Wakes, told no value is coming", tone: "warn" as const },
      { k: "To undo", v: "The agent asks again" },
    ],
    confirm: "Decline",
    keep: "Keep it open",
  };
}

/** How many people's agents a shared sign-in reaches; null while the team's roster is not held, which the review says rather than count another team's. */
const signsInAsYou = (people: number | null): SwitchLedger["figures"][number] => ({ value: people === null ? "?" : String(people), label: people === 1 ? "person's agents sign in as you" : "people's agents sign in as you", tone: "warn" });
const notCounted = (people: number | null, team: string | null): SwitchLedger["rows"] => (people === null && team ? [{ k: "How many people", v: `Not known here: ${team} isn't the open workspace, or hasn't loaded`, tone: "warn" }] : []);

/** Sharing a sign-in with a team gives every agent there the person's own session, so it is reviewed first, with what the check found. */
export function shareSigninLedger(r: { host: string; team: string; people: number | null; laptop: string; cookies: number; account_hint?: string; only?: string[] }): SwitchLedger {
  return {
    name: `Share your ${r.host} sign-in`,
    subject: r.only?.length ? `${r.team} · Only ${r.only.join(", ")}` : `Team · ${r.team}`,
    shift: null,
    figures: [
      signsInAsYou(r.people),
      { value: String(r.cookies), label: r.cookies === 1 ? "cookie" : "cookies" },
    ],
    rows: [
      ...notCounted(r.people, r.team),
      { k: "Site", v: r.host },
      { k: "Account", v: r.account_hint ? `${r.account_hint}, from Chrome on ${r.laptop}` : `Yours, from Chrome on ${r.laptop}`, tone: "warn" },
      { k: "Stays alive", v: "Agents write newer cookies back" },
      { k: "To undo", v: "Delete it, then sign out on the site", tone: "warn" },
    ],
    confirm: r.only?.length ? "Share with them" : "Share with the team",
    keep: "Cancel",
  };
}

/** Filling every sign-in request from the person's Chrome with no press: who signs in as them, from which laptop, and on what. */
export function signinAutofillLedger(r: { team: string | null; people: number | null; laptop: string; laptops: string[]; asked: number }): SwitchLedger {
  return {
    name: "Sign-ins from Chrome",
    subject: r.team ? `Team · ${r.team}` : "Only me",
    figures: [
      r.team
        ? signsInAsYou(r.people)
        : { value: "You", label: "your agents sign in as you", tone: "warn" },
      { value: String(r.asked), label: r.asked === 1 ? "sign-in asked for now" : "sign-ins asked for now" },
    ],
    rows: [
      ...notCounted(r.people, r.team),
      { k: "Sites", v: "Any an agent asks for", tone: "warn" },
      { k: "Each ask", v: "Saved at once, no press" },
      { k: "Signed out", v: "Stays asked for, tried every 6h" },
      { k: "Mac asks", v: "Keychain once: Always Allow" },
    ],
    pick: { k: "Laptop", options: r.laptops, value: r.laptop },
    stop: "Press it again",
    confirm: "Turn on",
  };
}
