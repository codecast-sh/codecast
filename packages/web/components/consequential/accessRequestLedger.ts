// The review before the runner lets someone who asked read a session, or send
// into it (convex collab.decideSendAccess): it grants a capability, so never
// one bare press (AGENTS.md, consequential presses).
import { tActive } from "@codecast/shared/i18n";
import type { SwitchLedger } from "./ConsequentialSwitch";

/** One person's request as collab.collabRequests sends it. No `wants` is a request to send. */
export type AccessRequest = { grant_id: string; grantee_name?: string; grantee_image?: string; wants?: "read"; updated_at: number };

/** The request an answer was given to: the server refuses it once the request on that row is another one. */
export const seenRequest = (r: AccessRequest) => ({ wants: r.wants ?? ("send" as const), updated_at: r.updated_at });

export function accessRequestWords(r: AccessRequest): string {
  return r.wants === "read" ? tActive("wants to read this session") : tActive("wants to send messages and run commands here");
}

export function accessGrantWords(r: Pick<AccessRequest, "wants">): string {
  return r.wants === "read" ? tActive("can read this session") : tActive("can send into this session");
}

export function accessRequestLedger(r: AccessRequest, session: string): SwitchLedger {
  const read = r.wants === "read";
  return {
    name: read ? tActive("Let them read this session") : tActive("Let them send into this session"),
    subject: session,
    shift: null,
    figures: [],
    rows: [
      { k: tActive("Who"), v: r.grantee_name || tActive("A teammate"), tone: "warn" },
      { k: tActive("They can"), v: read ? tActive("Read all of it, past and future messages") : tActive("Send messages and run commands on your machine"), tone: "warn" },
      ...(read ? [{ k: tActive("They can't"), v: tActive("Send messages or run commands"), tone: "ok" as const }] : []),
      { k: tActive("To undo"), v: tActive("Revoke beside your composer") },
    ],
    confirm: tActive("Allow"),
    keep: tActive("Cancel"),
  };
}
