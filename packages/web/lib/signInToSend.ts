// A window with no account cannot send: there is no one to save the message
// for, and signing in clears whatever this window held (principalBoundary). So
// a composer asks this before it empties its box or paints a bubble: with no
// owner it refuses, the typed text stays where it is, and the person is asked
// to sign in, in a new tab so this one keeps their words. A signed-in window
// whose user row has not loaded yet still sends (pendingInputOwner falls back
// to the token's principal).
import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { useInboxStore } from "../store/inboxStore";
import { pendingInputOwner } from "../store/idbCache";

/** True when the send was refused because no one is signed in. */
export function refuseSignedOutSend(): boolean {
  if (pendingInputOwner(useInboxStore.getState().currentUser?._id)) return false;
  toast(tActive("Sign in to send"), {
    id: "sign-in-to-send",
    description: tActive("Your message is still in the box."),
    action: {
      label: tActive("Sign in"),
      onClick: () => window.open(`/login?return_to=${encodeURIComponent(window.location.pathname + window.location.search)}`, "_blank"),
    },
  });
  return true;
}
