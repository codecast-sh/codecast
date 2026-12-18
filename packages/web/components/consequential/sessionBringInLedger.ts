// The review before an owner brings a tagged teammate into a session they
// cannot see (convex sessionTags.ts): it shares the session, so never one bare
// press (AGENTS.md, consequential presses).
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

export function sessionBringInLedger(people: string[], session: string): SwitchLedger {
  return {
    name: tActive("Bring into this session"),
    subject: session,
    shift: null,
    figures: [],
    rows: [
      { k: tActive("Who"), v: people.join(", "), tone: "warn" },
      { k: tActive("They can"), v: tActive("Read all of it and type into it"), tone: "warn" },
      { k: tActive("They get"), v: tActive("Your message, as a notification") },
      { k: tActive("Everyone else"), v: tActive("Still can't see it"), tone: "ok" },
      { k: tActive("To undo"), v: tActive("Revoke beside your composer ends both") },
    ],
    confirm: tActive("Bring in"),
    keep: tActive("Cancel"),
  };
}
