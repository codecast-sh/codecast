// The Files page's Session tab: every file the linked session edited, read or
// named, grouped, newest first. A click opens the file; with the list
// focused, the arrow keys step to the next file and open it, so a person flips
// through what the agent touched without leaving the keyboard.

import { memo, useRef } from "react";
import { ChevronDown, File, FileText } from "lucide-react";
import { isVaultMarkdownPath } from "@codecast/shared/contracts";
import { useSessionFiles } from "../../../hooks/useSessionFiles";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useAgentStore } from "../../../lib/code/agent/agentStore";
import { SESSION_FILE_KINDS, SESSION_FILE_LABEL } from "../../../lib/code/agent/sessionFiles";
import { SessionMark } from "./SessionMark";
import { PresenceDot } from "./PresenceDot";


const splitPath = (p: string) => {
  const i = p.lastIndexOf("/");
  return i < 0 ? { name: p, dir: "" } : { name: p.slice(i + 1), dir: p.slice(0, i) };
};

export const SessionFilesPane = memo(function SessionFilesPane({ vaultId, activePath, onOpen, onStep = onOpen }: { vaultId: string; activePath: string | null; onOpen(path: string): void; /** The arrow keys' open, which keeps a drawer around the list open. */ onStep?(path: string): void }) {
  const { sessionId, files } = useSessionFiles(vaultId);
  const pickRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  useWatchEffect(() => {
    if (activePath) listRef.current?.querySelector(`[data-session-file="${CSS.escape(activePath)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activePath]);

  const pick = () => {
    const r = pickRef.current?.getBoundingClientRect();
    useAgentStore.getState().openPicker({ vaultId, anchor: r ? { left: r.left, top: r.top, bottom: r.bottom } : null });
  };

  const step = (delta: number) => {
    if (!files.length) return;
    const at = files.findIndex((f) => f.path === activePath);
    const next = at < 0 ? (delta > 0 ? 0 : files.length - 1) : Math.min(files.length - 1, Math.max(0, at + delta));
    onStep(files[next].path);
  };

  return (
    <div className="h-full flex flex-col text-[13px]">
      <button
        ref={pickRef}
        type="button"
        onClick={pick}
        className="flex h-8 shrink-0 items-center gap-1.5 border-b border-sol-border/30 px-3 text-left text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text"
        aria-label="Change the linked session"
      >
        {sessionId ? <SessionMark id={sessionId} className="min-w-0 flex-1" /> : <span className="flex-1 text-sol-text-dim">No session</span>}
        <ChevronDown className="h-3 w-3 shrink-0 opacity-60" />
      </button>
      <div
        ref={listRef}
        role="listbox"
        aria-label="Files this session touched"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "j") step(1);
          else if (e.key === "ArrowUp" || e.key === "k") step(-1);
          else return;
          e.preventDefault();
        }}
        className="flex-1 min-h-0 overflow-y-auto px-1 py-1 outline-none select-none"
      >
        {sessionId && !files.length && <div className="px-3 py-6 text-center text-xs text-sol-text-dim">No files yet</div>}
        {SESSION_FILE_KINDS.map((kind) => {
          const group = files.filter((f) => f.kind === kind);
          if (!group.length) return null;
          return (
            <div key={kind} className="mb-1.5">
              <div className="flex items-center gap-1.5 px-2 pt-1 pb-0.5 text-mark uppercase tracking-wide">
                <span className={SESSION_FILE_LABEL[kind].color}>{SESSION_FILE_LABEL[kind].label}</span>
                <span className="tabular-nums text-sol-text-dim">{group.length}</span>
              </div>
              {group.map((f) => {
                const { name, dir } = splitPath(f.path);
                const active = f.path === activePath;
                const Icon = isVaultMarkdownPath(f.path) ? FileText : File;
                return (
                  <button
                    key={f.path}
                    type="button"
                    role="option"
                    aria-selected={active}
                    tabIndex={-1}
                    title={f.path}
                    data-session-file={f.path}
                    onClick={() => onOpen(f.path)}
                    className={`flex w-full items-center gap-1.5 rounded-sm px-2 py-[3px] text-left transition-colors ${
                      active ? "bg-sol-bg-highlight text-sol-text" : "text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0 opacity-60" />
                    <span className="shrink-0 truncate">{name}</span>
                    {dir && <span className="min-w-0 truncate text-meta text-sol-text-dim">{dir}</span>}
                    <span className="ml-auto pr-1 empty:hidden">
                      <PresenceDot vaultId={vaultId} path={f.path} />
                    </span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
});
