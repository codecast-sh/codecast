// Vault note reading view: breadcrumbs, title, typed properties, rendered
// markdown body with live wiki links, embeds, callouts, and vault-served
// images. Link behavior (resolution, navigation, embeds, tags) comes from the
// shared useVaultLinkCtx hook so hover-preview cards behave identically.

import { memo, Suspense, useMemo } from "react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { BookOpen, FileText, FileWarning, Pencil } from "lucide-react";
import { noteDisplayName } from "./VaultExplorer";
import { MenuKeyCaps } from "../KeyboardShortcutsHelp";
import { withShortcut } from "../../shortcuts";
import { VaultFileHeader } from "./VaultFileHeader";
import { VaultLinkContext, VaultMarkdown, FoldScopeContext } from "./VaultMarkdown";
import { useVaultLinkCtx } from "./useVaultLinkCtx";
import { splitFrontmatter } from "../../lib/vault/frontmatter";
import { useVaultStore } from "../../store/vaultStore";
import { vaultIndex, useVaultIndexVersion } from "../../lib/vault/indexHost";
import { headingSlugs } from "../../lib/vault/parseNote";
import { VaultProperties } from "./VaultProperties";
import { useVaultEntryState } from "./useVaultEntry";
import { useVaultBodyRead } from "./useVaultBodyRead";
import { DaemonReconnecting, FileUnavailable } from "./FileUnavailable";
import type { VaultViewMode } from "../../lib/vault/viewMode";
import { lazyNamed } from "../../lib/lazyNamed";

// Compat re-export: several vault modules import this from here.
export { splitFrontmatter };

// CodeMirror and the markdown grammar are ~100kB that reading a note never
// needs; the editor loads the first time someone actually edits.
const VaultEditor = lazyNamed(() => import("./VaultEditor"), "VaultEditor");

// Per-note scroll positions, session-lived. Restored when a note reopens;
// a search-hit targetLine wins over memory.
const scrollMemory = new Map<string, number>();

export const VaultNoteView = memo(function VaultNoteView({
  path,
  targetLine,
  mode = "reading",
  onToggleEdit,
  onNavigate,
}: {
  path: string;
  /** Source line to bring into view (search hits carry it via ?l=). Rendered
   *  markdown has no per-line anchors, so we scroll to the nearest heading at
   *  or above the line — the same section the hit lives in. */
  targetLine?: number;
  /** Reading, live preview, or raw source. The breadcrumbs and title stay put
   *  across every switch so the three read as one note rather than three
   *  screens. */
  mode?: VaultViewMode;
  onToggleEdit?: () => void;
  onNavigate: (path: string | null) => void;
}) {
  const body = useVaultStore((s) => s.bodies[path]);
  const isRemote = useVaultStore((s) => s.isRemote);
  const loading = useVaultStore((s) => !!s.loadingPaths[path]);
  const [entryState, askEntryAgain] = useVaultEntryState(path);

  const title = noteDisplayName(path.slice(path.lastIndexOf("/") + 1));

  const [frontmatter, markdown] = useMemo(
    () => splitFrontmatter(body?.content ?? ""),
    [body?.content],
  );

  // Bodies normally arrive with the scan, but some never do: a mirrored vault
  // ships metadata for every note and bodies on demand, an ignored note (a
  // generated .md, a worktree's copy of the docs) is left out of the prefetch
  // so it never reaches the index, and a note the scan missed (newer than a
  // cached list) only joined it when opened. Fetch those like code is.
  const read = useVaultBodyRead(path, isRemote || entryState === "present");

  // Re-render (and re-resolve every wiki link) whenever the index changes — a
  // new note can turn a dangling link live without this note re-parsing.
  useVaultIndexVersion();

  const linkCtx = useVaultLinkCtx(path, (p) => onNavigate(p));

  // Capture scroll position (rAF-throttled) and restore it when the note
  // reopens without an explicit target.
  useWatchEffect(() => {
    const container = document.querySelector("[data-vault-note-scroll]");
    if (!container || !body) return;
    if (!targetLine) {
      const saved = scrollMemory.get(path);
      if (saved !== undefined) container.scrollTop = saved;
      else container.scrollTop = 0;
    }
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        scrollMemory.set(path, container.scrollTop);
      });
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
     
  }, [path, !!body]);

  // Scroll a search hit's section into view once the body has rendered, using
  // the DEDUPED slug for that occurrence (duplicate heading texts get -2/-3).
  useWatchEffect(() => {
    if (!targetLine || !body) return;
    const headings = vaultIndex.note(path)?.parsed?.headings ?? [];
    const slugs = headingSlugs(headings);
    let idx = -1;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].line <= targetLine) idx = i;
    }
    if (idx === -1) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(`vh-${slugs[idx]}`);
      el?.scrollIntoView({ block: "start" });
      el?.classList.add("vault-flash");
      setTimeout(() => el?.classList.remove("vault-flash"), 1400);
    });
    return () => cancelAnimationFrame(raf);
  }, [targetLine, path, !!body]);

  if (entryState === "missing" && !body) {
    return (
      <FileUnavailable path={path} icon={<FileText className="w-8 h-8 text-sol-text-dim opacity-40" />} title="Not on disk" onRetry={askEntryAgain} />
    );
  }

  return (
    <div className="h-full overflow-y-auto" data-vault-note-scroll>
      <div className="max-w-3xl mx-auto px-8 py-6">
        <VaultFileHeader
          path={path}
          title={title}
          actions={
            onToggleEdit ? (
            <button
              type="button"
              onClick={onToggleEdit}
              aria-pressed={mode !== "reading"}
              title={
                mode === "reading"
                  ? withShortcut("Edit", "vault.toggleEdit")
                  : withShortcut(`Read, editing in ${mode === "live" ? "live preview" : "source"}`, "vault.toggleEdit")
              }
              className={`mt-1.5 flex-shrink-0 transition-colors ${
                mode !== "reading" ? "text-sol-cyan" : "text-sol-text-dim hover:text-sol-text"
              }`}
            >
              {mode === "reading" ? <Pencil className="w-4 h-4" /> : <BookOpen className="w-4 h-4" />}
            </button>
            ) : null
          }
        />

        {mode !== "reading" ? (
          <Suspense
            fallback={<div className="text-sm text-sol-text-dim py-8">Loading editor…</div>}
          >
            {/* Keyed by path: an editor instance owns one note's document,
                undo history and save timer. Handing it a different note would
                keep the old text on screen and flush it to the new path. */}
            <VaultEditor
              key={path}
              path={path}
              mode={mode}
              onExit={() => onToggleEdit?.()}
              onNavigate={onNavigate}
            />
          </Suspense>
        ) : (
          <VaultLinkContext.Provider value={linkCtx}>
            {frontmatter && (
              <VaultProperties
                frontmatter={vaultIndex.note(path)?.parsed?.frontmatter ?? null}
                raw={frontmatter}
                onTagClick={(t) => useVaultStore.getState().openTagPane(t.replace(/^#/, ""))}
              />
            )}

            {body?.content.trim() ? (
              <div className="vault-prose prose prose-sm max-w-none">
                <FoldScopeContext.Provider value={path}>
                  <VaultMarkdown content={markdown} />
                </FoldScopeContext.Provider>
              </div>
            ) : !body && entryState === "unanswered" ? (
              <DaemonReconnecting path={path} onRetry={askEntryAgain} />
            ) : !body && read.failReason && !loading ? (
              <FileUnavailable
                path={path}
                icon={<FileWarning className="w-8 h-8 text-sol-yellow opacity-70" />}
                title="Couldn't read"
                detail={read.failReason}
                onRetry={read.retry}
              />
            ) : !body ? (
              <div className="text-sm text-sol-text-dim py-8">Loading note…</div>
            ) : (
              <div className="text-sm text-sol-text-dim py-8">
                This note is empty. Press <MenuKeyCaps action="vault.toggleEdit" /> to write in it.
              </div>
            )}
          </VaultLinkContext.Provider>
        )}

        {body && mode === "reading" && (
          <div className="mt-8 pt-2 border-t border-sol-border/20 flex items-center gap-3 text-meta text-sol-text-dim">
            <span className="tabular-nums">{vaultIndex.note(path)?.parsed?.wordCount ?? 0} words</span>
            <span className="tabular-nums">{vaultIndex.backlinks(path).length} backlinks</span>
          </div>
        )}
      </div>
    </div>
  );
});
