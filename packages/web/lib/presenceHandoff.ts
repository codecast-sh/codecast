// A passkey for a Vault action on a client that cannot run a passkey ceremony
// itself: the phone, and the desktop app (Electron has no platform passkeys).
// It opens a presence challenge (convex/passkeys.ts), keeps the grant string
// the begin handed it in memory, hands the ceremony to the web origin's
// /confirm page in a browser, and settles on what the challenge reached:
// granted, or not. A person with no passkey yet enrolls on the same page
// first, then confirms. The caller runs the gated action with the grant
// string only when this answers one; the server's gate is what holds either
// way, and the string is the only thing that spends the grant.
//
// Pure on purpose (the phone and the desktop each pass their browser and
// their Convex client), so it is reachable from the mobile bundle and testable.

import type { PresenceAction, PresenceChallengeState, PresenceGrant } from "@codecast/shared/contracts/secrets";

type Status = PresenceChallengeState["status"];

/** What presenceBegin and registrationBegin answer; presenceBegin's carries the grant string. */
export type OpenedChallenge = { challenge_id: string; grant?: PresenceGrant } | { error: string; needs_passkey?: boolean };

export interface PresenceHandoffDeps {
  /** The web origin the /confirm page is served from. */
  webBase: string;
  begin: (action: PresenceAction, target: string) => Promise<OpenedChallenge>;
  /** Open an enrollment; a second passkey passes an add_passkey `grant`. */
  enroll: (grant?: PresenceGrant) => Promise<OpenedChallenge>;
  /** Show a page; resolves when the person closes it, or with "opened" when the browser cannot say (Android). */
  open: (url: string) => Promise<"closed" | "opened">;
  /** Close the page this opened, once the challenge settled. */
  close: () => void;
  /** Follow one challenge's status; returns the unsubscribe. */
  watch: (challengeId: string, onStatus: (status: Status | null) => void) => () => void;
  /** The challenge's status right now. */
  read: (challengeId: string) => Promise<Status | null>;
  /** How long a challenge waits for its assertion (PRESENCE_TTL_MS). */
  ttlMs: number;
}

export function confirmPageUrl(webBase: string, challengeId: string): string {
  return `${webBase.replace(/\/+$/, "")}/confirm?c=${encodeURIComponent(challengeId)}`;
}

/** The grant string once the person confirmed `action` on `target`, else null. Throws with the server's words when the challenge cannot open. */
export async function confirmPresenceViaWeb(action: PresenceAction, target: string, deps: PresenceHandoffDeps): Promise<PresenceGrant | null> {
  let opened = await deps.begin(action, target);
  if ("needs_passkey" in opened && opened.needs_passkey) {
    const enrolled = await deps.enroll();
    if ("error" in enrolled) throw new Error(enrolled.error);
    // A finished enrollment uses its challenge up.
    if ((await onConfirmPage(enrolled.challenge_id, deps)) !== "used") return null;
    opened = await deps.begin(action, target);
  }
  if ("error" in opened) throw new Error(opened.error);
  return (await onConfirmPage(opened.challenge_id, deps)) === "granted" ? opened.grant ?? null : null;
}

/**
 * Settings' Add on a client that hands off: the first passkey enrolls at
 * once; another first confirms add_passkey with one already there, then
 * enrolls spending that grant. True once the new passkey is stored.
 */
export async function addPasskeyViaWeb(hasPasskeys: boolean, deps: PresenceHandoffDeps): Promise<boolean> {
  let grant: PresenceGrant | undefined;
  if (hasPasskeys) {
    const granted = await confirmPresenceViaWeb("add_passkey", "self", deps);
    if (!granted) return false;
    grant = granted;
  }
  const opened = await deps.enroll(grant);
  if ("error" in opened) throw new Error(opened.error);
  return (await onConfirmPage(opened.challenge_id, deps)) === "used";
}

/**
 * Open the confirm page for one challenge and settle on the first status past
 * pending, closing the page then. A person who closes the page first settles
 * it on a fresh read, since the grant can land a moment before its push.
 */
function onConfirmPage(challengeId: string, deps: PresenceHandoffDeps): Promise<Status | null> {
  return new Promise((resolve) => {
    let done = false;
    let stop = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: Status | null) => {
      if (done) return;
      done = true;
      stop();
      clearTimeout(timer);
      resolve(status);
    };
    const settleNow = () => void deps.read(challengeId).then(finish, () => finish(null));
    stop = deps.watch(challengeId, (status) => {
      if (!status || status === "pending") return;
      deps.close();
      finish(status);
    });
    if (done) stop();
    void deps.open(confirmPageUrl(deps.webBase, challengeId)).then(
      (how) => {
        if (how === "closed") settleNow();
        else timer = setTimeout(settleNow, deps.ttlMs);
      },
      settleNow,
    );
  });
}
