// What the machines page and the phone say about the logins a person's computer sends to their machines
// (contracts/loginReport.ts): on the computer, a login that is about to be removed from them; on a machine, the
// computer a login there comes from when another one's was refused. Pure, and shared by both apps, so imports stay relative.
import { deviceDisplayName, loginLabel, type LeavingLogin } from "@codecast/shared/contracts";
import { whenSaid } from "@codecast/shared/time";
import type { TranslateFn } from "@codecast/shared/i18n";
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";
import type { Device } from "./deviceRow";

export type LoginMachine = Pick<Device, "device_id" | "label" | "platform" | "display_name" | "online" | "is_remote" | "login_report" | "login_answers">;

export type LeavingNotice = {
  login: string;
  since: number;
  words: string;
  /** The press that has not been carried out yet; the other one is still open. */
  answered?: "remove" | "keep";
  /** Its removal has begun, so there is nothing left to press. */
  begun: boolean;
  /** What Remove now asks to confirm. */
  review: SwitchLedger;
};

const isMac = (d: Pick<Device, "platform">) => /darwin|mac/i.test(d.platform);

/** One line per login that is gone from computer `d` and about to leave the person's machines. */
export function leavingNotices(d: LoginMachine, roster: readonly LoginMachine[], now: number, t: TranslateFn): LeavingNotice[] {
  if (d.is_remote) return [];
  const byId = new Map(roster.map((m) => [m.device_id, m]));
  return (d.login_report?.leaving ?? []).map((l) => {
    const count = l.machines.length + (l.unnamed ?? 0);
    const answered = d.login_answers?.find((a) => a.login === l.login && a.since === l.since)?.says;
    return { login: l.login, since: l.since, words: leavingWords(d, l, { byId, count, answered, now, t }), ...(answered ? { answered } : {}), begun: !!l.removing, review: loginRemovalLedger(d, l, byId, count, t) };
  });
}

function leavingWords(d: LoginMachine, l: LeavingLogin, { byId, count, answered, now, t }: { byId: Map<string, LoginMachine>; count: number; answered?: "remove" | "keep"; now: number; t: TranslateFn }): string {
  const args = { login: loginLabel(l.login), count };
  const here = isMac(d) ? "mac" : "computer";
  if (answered === "keep") {
    return d.online
      ? t("{login} stays on {count, plural, one {# machine} other {# machines}}", args)
      : t("{login} stays on {count, plural, one {# machine} other {# machines}}. {here, select, mac {This Mac} other {This computer}} is told once it is back online", { ...args, here });
  }
  if (!d.online && (answered === "remove" || l.removing || now >= l.at)) {
    return t("{login} is signed out on {here, select, mac {this Mac} other {this computer}} and will be removed from {count, plural, one {# machine} other {# machines}} once it is back online", { ...args, here });
  }
  if (answered === "remove" || l.removing || now >= l.at) {
    const asleep = !l.unnamed && l.machines.every((id) => byId.get(id)?.online === false);
    return asleep
      ? t("{login} is signed out on {here, select, mac {this Mac} other {this computer}} and will be removed from {count, plural, one {# machine once it wakes} other {# machines once they wake}}", { ...args, here })
      : t("{login} is signed out on {here, select, mac {this Mac} other {this computer}} and is being removed from {count, plural, one {# machine} other {# machines}}", { ...args, here });
  }
  return t("{login} is signed out on {here, select, mac {this Mac} other {this computer}} and will be removed from {count, plural, one {# machine} other {# machines}} {when}", { ...args, here, when: whenSaid(l.at, now) });
}

/** The review before a login is removed from the machines at once. */
export function loginRemovalLedger(d: LoginMachine, l: LeavingLogin, byId: Map<string, LoginMachine>, count: number, t: TranslateFn): SwitchLedger {
  const login = loginLabel(l.login), computer = deviceDisplayName(d);
  const names = (ids: string[]) => ids.flatMap((id) => (byId.has(id) ? [deviceDisplayName(byId.get(id)!)] : [])).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const machines = (n: number) => t("{count, plural, one {# machine} other {# machines}}", { count: n });
  const asleep = l.machines.filter((id) => byId.get(id)?.online === false).length;
  return {
    name: t("Remove {login} now", { login }),
    subject: t("Signed out on {computer}", { computer }),
    shift: null,
    figures: [{ value: String(count), label: t("{count, plural, one {machine loses it} other {machines lose it}}", { count }), tone: "warn" }],
    rows: [
      { k: t("Goes from"), v: machines(count), list: names(l.machines) },
      ...(l.login === "provider-keys" ? [{ k: t("Also goes"), v: t("Keys set on those machines"), tone: "warn" as const }] : []),
      ...(l.stays?.length ? [{ k: t("Stays on"), v: machines(l.stays.length), list: names(l.stays) }] : []),
      ...(d.online ? [] : [{ k: t("When"), v: t("Once {computer} is online", { computer }) }]),
      ...(asleep ? [{ k: t("Asleep"), v: t("{count, plural, one {# loses it when it wakes} other {# lose it when they wake}}", { count: asleep }) }] : []),
      { k: t("To undo"), v: t("Sign in on {computer} again", { computer }) },
    ],
    confirm: t("Remove now"),
    keep: t("Cancel"),
  };
}

/** The logins on machine `deviceId` that come from another computer than one of the person's that offered its own, by the computer they come from. */
export function loginsFrom(deviceId: string, roster: readonly LoginMachine[]): Array<{ from: string | null; logins: string[] }> {
  const latest = new Map<string, { on_record: string; at: number }>();
  for (const d of roster) for (const r of d.login_report?.refused ?? []) {
    if (r.machine === deviceId && r.at > (latest.get(r.login)?.at ?? -1)) latest.set(r.login, r);
  }
  const by = new Map<string, string[]>();
  for (const [login, { on_record }] of latest) by.set(on_record, [...(by.get(on_record) ?? []), loginLabel(login)]);
  return [...by].map(([id, logins]) => {
    const mac = roster.find((d) => d.device_id === id);
    return { from: mac ? deviceDisplayName(mac) : null, logins: logins.sort((a, b) => a.localeCompare(b)) };
  }).sort((a, b) => Number(!a.from) - Number(!b.from) || (a.from ?? "").localeCompare(b.from ?? ""));
}

/** One of those as a line. A computer that left the roster has no name to show, and its id is never shown. */
export const loginsFromWords = (x: { from: string | null; logins: string[] }, t: TranslateFn): string =>
  t("{logins} from {computer}", { logins: x.logins.join(", "), computer: x.from ?? t("another computer of yours") });
