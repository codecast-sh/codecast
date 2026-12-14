import { Terminal } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { TmuxInstallCommand } from "./TmuxInstallCommand";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { useStatusNotice, type StatusNotice } from "../hooks/useStatusNotice";
import { TMUX_NEEDED_FOR, tmuxInstallCommand } from "../lib/setupProgress";

// Dismissing this corner notice does not drop the reminder: the setup
// checklist and its nudge strip keep an "Install tmux" step until the daemon
// reports tmux installed (lib/setupProgress).
const DISMISS_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export function TmuxMissingBanner() {
  useStatusNotice("tmux-missing", useTmuxMissingNotice());
  return null;
}

// Every hook runs before the first early return, so the notice can bail out
// in whatever order reads best.
function useTmuxMissingNotice(): StatusNotice | null {
  const initialized = useInboxStore(s => s.clientStateInitialized);
  const dismissedTs = useInboxStore(s => s.clientState.dismissed?.tmux_missing ?? 0);
  const updateDismissed = useInboxStore(s => s.updateClientDismissed);

  const { user } = useCurrentUser();

  const isDismissed = dismissedTs > 0 && Date.now() - dismissedTs < DISMISS_DURATION_MS;

  if (!initialized || isDismissed) return null;
  if (user === undefined) return null;
  if (user?.has_tmux !== false) return null;

  const lastSeen = user?.daemon_last_seen || user?.last_heartbeat;
  if (!lastSeen || Date.now() - lastSeen > 24 * 60 * 60 * 1000) return null;

  const installCmd = tmuxInstallCommand(user?.cli_platform);

  return {
    tone: "yellow",
    icon: Terminal,
    title: "tmux is not installed on your machine",
    detail: (
      <>
        {TMUX_NEEDED_FOR} need it. Install with{" "}
        <TmuxInstallCommand cmd={installCmd} className="bg-sol-bg-inset text-sol-text-muted hover:bg-sol-bg-highlight hover:text-sol-text" />
      </>
    ),
    onDismiss: () => updateDismissed("tmux_missing", Date.now()),
  };
}
