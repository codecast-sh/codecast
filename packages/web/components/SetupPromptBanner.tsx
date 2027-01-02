import { useState } from "react";
import { useStoredQuery } from "../hooks/useStoredQuery";
import { api } from "@codecast/convex/convex/_generated/api";
import Link from "next/link";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { X, Terminal, ArrowRight } from "lucide-react";
import { useInboxStore } from "../store/inboxStore";
import { useMountEffect } from "../hooks/useMountEffect";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { setupPromptMessage } from "../lib/setupPrompt";

const DISMISS_DURATION_MS = 24 * 60 * 60 * 1000;

export function SetupPromptBanner() {
  const dismissedTs = useInboxStore(s => s.clientState.dismissed?.setup_prompt ?? 0);
  const updateDismissed = useInboxStore(s => s.updateClientDismissed);
  const [mounted, setMounted] = useState(false);

  const { user } = useCurrentUser();
  // Live only until the account has a session: this banner is mounted in every window, and each heartbeat of the
  // person's agents re-ran the question, 300 times a minute (2027-01-01).
  const [hasSessionsFor, setHasSessionsFor] = useState<string | null>(null);
  const settled = !!user?._id && hasSessionsFor === String(user._id);
  const conversationsResult = useStoredQuery(
    api.conversations.listConversations,
    user?._id && !settled ? { filter: "my", limit: 1 } : "skip"
  ).data;
  const hasSessions = settled || (conversationsResult?.conversations?.length ?? 0) > 0;
  useWatchEffect(() => {
    if (user?._id && hasSessions) setHasSessionsFor(String(user._id));
  }, [user?._id, hasSessions]);

  useMountEffect(() => { setMounted(true); });

  const isDismissed = dismissedTs > 0 && Date.now() - dismissedTs < DISMISS_DURATION_MS;

  if (!mounted || isDismissed) return null;
  if (user === undefined || (!settled && conversationsResult === undefined)) return null;

  const message = setupPromptMessage(!!user?.cli_version, hasSessions);
  if (!message) return null;

  return (
    <div data-cc-banner className="bg-gradient-to-r from-sol-yellow/10 via-sol-orange/10 to-sol-yellow/10 border-b border-sol-yellow/30">
      <div className="px-4 py-2 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <Terminal className="w-4 h-4 text-sol-yellow flex-shrink-0" />
          <span className="text-sm text-sol-text truncate">{message}</span>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Link
            href="/settings/cli"
            className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium bg-sol-yellow/20 hover:bg-sol-yellow/30 text-sol-yellow rounded transition-colors"
          >
            Setup
            <ArrowRight className="w-3 h-3" />
          </Link>
          <button
            onClick={() => updateDismissed("setup_prompt", Date.now())}
            className="p-1 text-sol-text-dim hover:text-sol-text transition-colors"
            aria-label="Dismiss"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
