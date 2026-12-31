// The review before a team's Vault opens to its admins only
// (components/settings/VaultAdminsOnly, convex vaultAccess.adminsOnlyPreview).
// `everyone`: secrets the whole team can use without managing, which stay so.
// `stored`: a secret that closes holds a value, so someone may have a copy.
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "../components/consequential/ConsequentialSwitch";

// `shared`: on, what the whole team can still use.
// `asked`: how many of `open` are requests that also keep the member who asked.
// `closing`: a closing under way or stopped (convex vault_closings).
export type AdminsOnlyPreview = { on: boolean; closing: { left: number; stopped: boolean } | null; shared: { short_id: string; name: string }[]; open: number; asked: number; restricted: number; everyone: number; loses: string[]; stored: boolean };

const names = (list: string[]) => list.slice(0, 3).join(", ") + (list.length > 3 ? ` +${list.length - 3}` : "");

/** Why there is no count to confirm: it is on its way, the server said no, or it failed and can be asked again. */
export type NoCount = "loading" | "refused" | { retry: () => void };

/** How a closing stands, short; null when none is under way. `on` is the switch as pressed, which the server may not have answered yet. */
export function closingWord(on: boolean, p: AdminsOnlyPreview | null | undefined): { text: string; stopped: boolean } | null {
  const c = p && (p.closing ?? (on && !p.on ? { left: p.open, stopped: false } : null));
  if (!c) return null;
  if (c.stopped) return { stopped: true, text: c.left ? tActive("Stopped · {count} still open", { count: c.left }) : tActive("Stopped · old values not all checked") };
  return { stopped: false, text: c.left ? tActive("Closing · {count} left", { count: c.left }) : tActive("Checking old values") };
}

export function vaultAdminsOnlyLedger(team: string, count: AdminsOnlyPreview | NoCount): SwitchLedger {
  const p = typeof count === "object" && "open" in count ? count : null;
  const retry = typeof count === "object" && "retry" in count ? count.retry : null;
  return {
    name: tActive("Admins only"),
    subject: team,
    figures: p
      ? [
          { value: String(p.open - p.asked), label: tActive("{count, plural, one {secret becomes admins only} other {secrets become admins only}}", { count: p.open - p.asked }), tone: "warn" },
          { value: String(p.loses.length), label: tActive("{count, plural, one {person loses use} other {people lose use}}", { count: p.loses.length }) },
        ]
      : [],
    rows: [
      ...(retry ? [{ k: tActive("Count"), v: tActive("Didn't load"), tone: "bad" as const, act: { label: tActive("Try again"), press: retry } }] : []),
      ...(p?.loses.length ? [{ k: tActive("Lose use"), v: names(p.loses), ...(p.loses.length > 3 ? { list: p.loses } : {}), tone: "warn" as const }] : []),
      ...(p?.loses.length && p.stored ? [{ k: tActive("Their copies"), v: tActive("Rotate what they used"), tone: "bad" as const }] : []),
      ...(p?.asked ? [{ k: tActive("Open requests"), v: tActive("{count} close to admins and whoever asked", { count: p.asked }), tone: "warn" as const }] : []),
      ...(p?.restricted ? [{ k: tActive("Already restricted"), v: tActive("{count} stay as they are", { count: p.restricted }) }] : []),
      ...(p?.everyone ? [{ k: tActive("Everyone can use"), v: tActive("{count} stay readable by the whole team", { count: p.everyone }), tone: "warn" as const }] : []),
      { k: tActive("New secrets"), v: tActive("Admins, whoever adds one and whoever asked for it") },
      { k: tActive("Read by agents"), v: tActive("The agents of whoever can use it") },
      { k: tActive("Replace a value"), v: tActive("A person, on the Vault page") },
    ],
    stop: tActive("Turn off here · closed secrets stay closed"),
    confirm: tActive("Make admins only"),
    ...(p ? {} : { blocked: count === "refused" ? tActive("Admins only can do this") : retry ? tActive("Count didn't load") : tActive("Working it out") }),
  };
}
