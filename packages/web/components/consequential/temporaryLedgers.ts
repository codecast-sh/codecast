// Delete now on a temporary session (convex sessionDelete.deleteTemporaryNow), through the shared review: the session leaves every
// list at once, its rows go a day later, and Keep brings it back until then. Plain data, built with the active translator.
import type { TranslateFn } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function deleteTemporaryLedger(t: TranslateFn, r: { title: string; messages: number }): SwitchLedger {
  return {
    name: t("Delete temporary session"),
    subject: r.title,
    shift: null,
    figures: [{ value: String(r.messages), label: t("messages"), tone: "warn" }],
    rows: [
      { k: t("Hidden"), v: t("At once, on every device") },
      { k: t("Rows deleted"), v: t("In 24 hours"), tone: "warn" },
      { k: t("Undo"), v: t("Keep it from Recently expired") },
      { k: t("Agent"), v: t("Must be stopped"), tone: "warn" },
    ],
    confirm: t("Delete now"),
    keep: t("Cancel"),
  };
}
