// The review before the runner brings a tagged teammate into a session they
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
      { k: tActive("They get"), v: tActive("A notification that opens it") },
      { k: tActive("Everyone else"), v: tActive("Still can't see it"), tone: "ok" },
      { k: tActive("To undo"), v: tActive("Revoke beside your composer ends both") },
    ],
    confirm: tActive("Bring in"),
    keep: tActive("Cancel"),
  };
}

/** A teammate someone @-tagged who cannot see the session (collab.collabRequests), as the request card says it. */
export type TagRequest = { grantee_user_id: string; grantee_name?: string; tagged_by?: string; tagged_by_name?: string; can_bring_in?: boolean; runner_name?: string };

export function tagRequestWords(r: TagRequest, meId: string | null): string {
  const name = r.grantee_name || tActive("A teammate");
  if (!r.can_bring_in) return tActive("{name} can't see this session yet. Waiting on {runner} to bring them in", { name, runner: r.runner_name ?? tActive("its owner") });
  if (r.tagged_by === meId) return tActive("{name} can't see this session", { name });
  return tActive("{by} tagged {name}, who can't see this session", { by: r.tagged_by_name ?? tActive("Someone"), name });
}
