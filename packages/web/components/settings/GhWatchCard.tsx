// The fix for a machine whose gh cannot read the pull requests it watches (devices.gh_watch, docs S7), on its row in
// Settings > Machines, beside the card for a repository it cannot fetch. The command, with Copy; what it is for is on hover.
import { useState } from "react";
import { GH_LOGIN_COMMAND, ghWatchNow } from "@codecast/shared/contracts/watchedPr";
import { useT } from "../../hooks/useI18n";
import { copyToClipboard } from "../../lib/utils";
import { Button } from "../ui/button";
import type { Device } from "../../lib/deviceRow";

export function GhWatchCard({ d, now }: { d: Device; now: number }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const gh = ghWatchNow(d.gh_watch, now);
  if (!gh) return null;
  const hover = gh.problem === "signed_out"
    ? t("Signs gh in on this machine, so codecast can read the pull requests you shepherd from it. It picks up within a minute.")
    : t("Signs gh in, on this machine, with an account that can read the repository. Check the repository name too. It picks up within a minute.");
  return (
    <div data-gh-watch-card className="mt-2 space-y-2 rounded-md bg-sol-yellow/[0.07] p-3" title={hover}>
      <div className="text-meta font-medium text-sol-yellow">
        {gh.problem === "signed_out" ? t("gh is signed out on this machine") : t("gh has no access to {repos}", { repos: (gh.repos ?? []).join(", ") })}
      </div>
      <div className="flex items-start gap-2">
        <code className="flex-1 select-all break-all rounded bg-sol-bg-alt px-2 py-1.5 font-mono text-meta text-sol-text-secondary">{GH_LOGIN_COMMAND}</code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 shrink-0 px-2 text-meta"
          onClick={() => { void copyToClipboard(GH_LOGIN_COMMAND); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
        >
          {copied ? t("Copied") : t("Copy")}
        </Button>
      </div>
    </div>
  );
}
