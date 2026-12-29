// The review before a team's Vault opens to its admins only
// (components/settings/VaultAdminsOnly, convex vaultAccess.adminsOnlyPreview).
// `everyone`: secrets the whole team can use without managing, which stay so.
// `stored`: a secret that closes holds a value, so someone may have a copy.
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";

export type AdminsOnlyPreview = { open: number; restricted: number; everyone: number; loses: string[]; stored: boolean };

const names = (list: string[]) => list.slice(0, 3).join(", ") + (list.length > 3 ? ` +${list.length - 3}` : "");

export function vaultAdminsOnlyLedger(team: string, p: AdminsOnlyPreview | null | undefined): SwitchLedger {
  return {
    name: tActive("Admins only"),
    subject: team,
    figures: p
      ? [
          { value: String(p.open), label: tActive("{count, plural, one {secret becomes admins only} other {secrets become admins only}}", { count: p.open }), tone: "warn" },
          { value: String(p.loses.length), label: tActive("{count, plural, one {person loses use} other {people lose use}}", { count: p.loses.length }) },
        ]
      : [],
    rows: [
      ...(p?.loses.length ? [{ k: tActive("Lose use"), v: names(p.loses), ...(p.loses.length > 3 ? { list: p.loses } : {}), tone: "warn" as const }] : []),
      ...(p?.loses.length && p.stored ? [{ k: tActive("Their copies"), v: tActive("Rotate what they used"), tone: "bad" as const }] : []),
      ...(p?.restricted ? [{ k: tActive("Already restricted"), v: tActive("{count} stay as they are", { count: p.restricted }) }] : []),
      ...(p?.everyone ? [{ k: tActive("Everyone can use"), v: tActive("{count} stay readable by the whole team", { count: p.everyone }), tone: "warn" as const }] : []),
      { k: tActive("New secrets"), v: tActive("Admins, and whoever adds one") },
      { k: tActive("Read by agents"), v: tActive("The agents of whoever can use it") },
      { k: tActive("Replace a value"), v: tActive("A person, on the Vault page") },
    ],
    stop: tActive("Turn off here · closed secrets stay closed"),
    confirm: tActive("Make admins only"),
    ...(p ? {} : { blocked: tActive("Working it out") }),
  };
}
