// The launch line of a run held to an account (a trigger's pin). The account is looked up when the line is built, and the
// line can wait before its shell runs it: a run is registered first, and a resume waits for its pane. The shared store and
// the machine's own login can change account in between, so a line that rides either one checks, in the shell and just
// before the agent starts, that it still holds the pinned account. A saved account's own credential file needs no such
// check: it is that account's and no other's.
import { activeStampPath, claudeJsonPath, type launchAccountPrefix, readActiveStamp, readOauthAccount, readProfileIndex } from "./ccAccounts.js";
import { FLEET_GATE_ACCOUNT, fleetStatePath, fleetStateMark } from "./ccFleetState.js";
import { launchOnlyIf, requireSourced } from "./providerKeyLaunch.js";

/** A store the shell inherited holds some other login. It goes first, so the agent reads the one the launch sources, or the
 *  machine's own when it sources none. */
const DROP_INHERITED_STORE = "unset CLAUDE_SECURESTORAGE_CONFIG_DIR; ";

/** `launch`'s prefix in the form that starts the agent on the account `pin` names, or not at all. */
export function fixedPinPrefix(launch: Pick<ReturnType<typeof launchAccountPrefix>, "prefix" | "account">, pin: string): string {
  const sourced = requireSourced(launch.prefix);
  const held = `${DROP_INHERITED_STORE}${sourced}`;
  if (launch.account === FLEET_GATE_ACCOUNT) {
    const mark = fleetStateMark(pin);
    return `${held}${launchOnlyIf('grep -qF -- "$2" "$1" 2>/dev/null && ! grep -qF -- "$3" "$1"', fleetStatePath(), mark.holds, mark.moving)}`;
  }
  if (sourced !== launch.prefix) return held;
  // Nothing is sourced: the run would start on the login the machine is signed in with.
  return `${held}${loginChecks(pin)}`;
}

/** The shell checks that the machine is signed in to `pin`'s account. Two files say who is signed in: codecast's own record,
 *  and Claude's, which a person's own sign-in changes first. At least one must name the account, and neither may name
 *  another, now or when the line runs: when they disagree, nothing here can tell which one the login follows. */
function loginChecks(pin: string): string {
  const { uuid, email } = readProfileIndex().profiles[pin] ?? {};
  const claude = readOauthAccount();
  const records = [
    { file: activeStampPath(), field: "key", now: readActiveStamp()?.key, pinned: [uuid, email] },
    // Claude's file has both. The id is the account; the email stands in for one that was saved without it.
    uuid ? { file: claudeJsonPath(), field: "accountUuid", now: claude?.accountUuid, pinned: [uuid] }
      : { file: claudeJsonPath(), field: "emailAddress", now: claude?.emailAddress, pinned: [email] },
  ].map((r) => ({ ...r, pinned: r.pinned.filter((v): v is string => !!v) }));
  const names = records.filter((r) => r.now);
  if (!names.length || names.some((r) => !r.pinned.includes(r.now))) return launchOnlyIf("false");
  return records.map(({ file, field, now, pinned }) => {
    const named = `"${field}": *"(${pinned.map((v) => v.replace(/[^\w@-]/g, "\\$&")).join("|")})"`;
    // A record that says nothing yet may go on saying nothing.
    return now ? launchOnlyIf('grep -qE -- "$2" "$1" 2>/dev/null', file, named)
      : launchOnlyIf('{ ! grep -qF -- "$3" "$1" 2>/dev/null || grep -qE -- "$2" "$1" 2>/dev/null; }', file, named, `"${field}":`);
  }).join("");
}
