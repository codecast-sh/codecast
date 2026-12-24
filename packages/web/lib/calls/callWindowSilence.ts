import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { track } from "../analytics";
import { desktopShellVersion } from "../desktop";
import { onHostAway } from "../voiceHostPulse";

/** The call window took a press and never answered it (lib/voiceHostPulse).
 *  A call opens in this window instead: say why it is here, and leave the
 *  trace that was missing when this went unseen for a day. */
export function watchCallWindowSilence(): () => void {
  return onHostAway((cmd, call) => {
    if (!cmd) return;
    track("call_window_silent", { command: cmd, shell: desktopShellVersion() ?? "unknown" });
    if (call === "nowhere") toast.error(tActive("The call window isn't answering. Try again, or restart codecast if it stays stuck"));
    if (call === "here") toast(tActive("The call window didn't answer, so your huddle opened here"));
  });
}
