// The launch line of a run held to an account (a trigger's pin). The account is looked up when the line is built, and the
// line can wait before its shell runs it: a run is registered first, and a resume waits for its pane. The shared store and
// the machine's own login can change account in between, so a line that rides either one checks, in the shell and just
// before the agent starts, that it still holds the pinned account. A saved account's own credential file needs no such
// check: it is that account's and no other's.
import { activeStampPath, claudeJsonPath, type launchAccountPrefix, readActiveStamp, readOauthAccount, readProfileIndex } from "./ccAccounts.js";
import { FLEET_GATE_ACCOUNT, fleetStatePath, fleetStateMark } from "./ccFleetState.js";
import { launchOnlyIf, requireSourced } from "./providerKeyLaunch.js";

/** `launch`'s prefix in the form that starts the agent on the account `pin` names, or not at all. */
export function fixedPinPrefix(launch: Pick<ReturnType<typeof launchAccountPrefix>, "prefix" | "account">, pin: string): string {
  const held = requireSourced(launch.prefix);
  if (launch.account === FLEET_GATE_ACCOUNT) {
    const mark = fleetStateMark(pin);
    return `${held}${launchOnlyIf('grep -qF -- "$2" "$1" 2>/dev/null && ! grep -qF -- "$3" "$1"', fleetStatePath(), mark.holds, mark.moving)}`;
  }
  if (held !== launch.prefix) return held;
  // Nothing is sourced: the run would start on the login the machine is signed in with.
  return `${held}${loginMarks(pin).map(([file, pattern]) => launchOnlyIf('grep -qE -- "$2" "$1" 2>/dev/null', file, pattern)).join("") || launchOnlyIf("false")}`;
}

/** The files that say now that the machine is signed in to `pin`'s account, and the text of each that says so: codecast's
 *  own record, and Claude's, which a person's own sign-in changes first. None when neither says it. */
function loginMarks(pin: string): [file: string, pattern: string][] {
  const { uuid, email } = readProfileIndex().profiles[pin] ?? {};
  const says = (field: string, value: string) => `"${field}": *"${value.replace(/[^\w@-]/g, "\\$&")}"`;
  const key = readActiveStamp()?.key;
  return [
    ...(key && (key === uuid || key === email) ? [[activeStampPath(), says("key", key)] as [string, string]] : []),
    ...(uuid && readOauthAccount()?.accountUuid === uuid ? [[claudeJsonPath(), says("accountUuid", uuid)] as [string, string]] : []),
  ];
}
