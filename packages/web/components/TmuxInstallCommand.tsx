"use client";
// The tmux install command as one press that copies it, shared by every place
// that says tmux is missing (the setup step, its nudge strip, a session start
// that failed on it), so the fix reads and copies the same everywhere.

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyToClipboard, cn } from "../lib/utils";

/** `cmd` comes from tmuxInstallCommand (lib/setupProgress). */
export function TmuxInstallCommand({ cmd, className }: { cmd: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const Icon = copied ? Check : Copy;
  return (
    <button
      type="button"
      data-tmux-install={cmd}
      title="Copy the install command"
      onClick={async () => {
        await copyToClipboard(cmd);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
      className={cn("inline-flex flex-shrink-0 items-center gap-1.5 rounded px-1.5 py-0.5 font-mono text-xs transition-colors", className)}
    >
      <Icon className="h-3 w-3" />
      {copied ? "Copied" : cmd}
    </button>
  );
}
