"use client";
// The project's repo link, on its About view (session-projects.md SP7): "this
// project is this repo". A new session started in a linked repo, on any machine,
// lands in the project when nothing else places it. Per person: a teammate sees
// their own link, never yours. Linking a repo another of your projects holds takes
// it over. "Move existing sessions" is the explicit one-time move of the repo's
// earlier sessions, reviewed first (with the server's own count of what it will take)
// and undone in one press. While a move or its undo runs, the row says how far it is;
// a link holding a move that can be undone cannot be unlinked or handed on until it
// is undone. Only the repo key leaves the page, never the remote the person typed.
import { useMemo, useState } from "react";
import { FolderGit2, Link2, Undo2, X } from "lucide-react";
import { toast } from "sonner";
import { normalizeGitRemote } from "@codecast/shared/contracts/gitRemote";
import { deviceDisplayName } from "@codecast/shared/contracts";
import {
  repoLinkCandidates,
  repoLinkCountText,
  repoLinkCanUndo,
  repoLinkHoldsMove,
  repoLinkRunLive,
  repoLinkTargetKey,
  takesLinkedSessions,
  targetOfLink,
  type ProjectRepoLinkRow,
  type RepoLinkTarget,
} from "@codecast/shared/contracts/projectRepoLink";
import { useCollectionRows } from "../../hooks/useCollectionRows";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { useT } from "../../hooks/useI18n";
import { useInboxStore } from "../../store/inboxStore";
import { wireTargetOf } from "../../store/projectRepoLinksSlice";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { repoLinkMoveLedger } from "../consequential/repoLinkMoveLedger";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";

const linkSig = (r: ProjectRepoLinkRow) => `${r.project_id}|${r.repo_key ?? ""}|${r.device_id ?? ""}|${r.folder_path ?? ""}|${r.move_mark ?? ""}|${r.moved_count ?? 0}|${r.move_run ?? ""}|${r.run_at ?? 0}|${r.preview ? `${r.preview.nonce}:${r.preview.count}:${r.preview.done}` : ""}`;
const button = "inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-cyan focus-visible:outline focus-visible:outline-sol-cyan";

/** What names a link on screen: the repo key, or the folder's path with its machine (named from the roster as it stands). */
function useTargetName() {
  return (t: RepoLinkTarget) => {
    if (t.kind === "repo") return { name: t.repo_key, where: null };
    const machine = ((useInboxStore.getState().machineRoster ?? []) as Array<{ device_id: string }>).find((d) => d.device_id === t.device_id);
    return { name: t.path, where: machine ? deviceDisplayName(machine as never) : t.device_id };
  };
}

function LinkRow({ link, projectTitle, takes, now }: { link: ProjectRepoLinkRow; projectTitle: string; takes: boolean; now: number }) {
  const t = useT();
  const nameOf = useTargetName();
  // The nonce of the review the person has open: the count that counts is the one the server wrote under it.
  const [review, setReview] = useState<string | null>(null);
  const target = targetOfLink(link);
  if (!target) return null;
  const shown = nameOf(target);
  const wire = wireTargetOf(target);
  const moved = link.moved_count ?? 0;
  const act = useInboxStore.getState;
  const live = repoLinkRunLive(link, now);
  const holds = repoLinkHoldsMove(link, now);
  const preview = review && link.preview?.nonce === review ? link.preview : null;
  const counted = preview?.done ? preview : null;
  const open = () => {
    const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    setReview(nonce);
    act().previewProjectRepoLinkMove(link.project_id, wire, nonce);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1" data-repo-link={repoLinkTargetKey(target)}>
      <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-sol-text-muted" aria-hidden />
      <span className="min-w-0 truncate font-mono text-xs text-sol-text" title={shown.name}>{shown.name}</span>
      {shown.where && <span className="text-xs text-sol-text-muted">{shown.where}</span>}
      {live ? (
        <span className="text-xs text-sol-text-muted" data-repo-link-running={link.move_run}>
          {link.move_run === "moving" ? t("Moving: {count, plural, one {# session} other {# sessions}} so far", { count: moved }) : t("Taking back: {count, plural, one {# session} other {# sessions}} left", { count: moved })}
        </span>
      ) : repoLinkCanUndo(link) ? (
        <button type="button" className={button} data-repo-link-undo onClick={() => { act().undoProjectRepoLinkMove(link.project_id, wire); toast(t("Taking the moved sessions back out")); }}>
          <Undo2 className="h-3 w-3" aria-hidden />{t("Undo move of {count, plural, one {# session} other {# sessions}}", { count: moved })}
        </button>
      ) : takes ? (
        <button type="button" className={button} data-repo-link-move onClick={open}>{t("Move existing sessions")}</button>
      ) : null}
      <button type="button" className={button} aria-label={t("Unlink")} title={holds ? t("Undo the move first") : t("Unlink")} disabled={holds} data-repo-link-remove onClick={() => act().removeProjectRepoLink(link.project_id, wire)}><X className="h-3 w-3" aria-hidden /></button>
      {review && (
        <SwitchReview
          ledger={{
            ...repoLinkMoveLedger(projectTitle, shown.name, counted ? { text: repoLinkCountText(counted), one: counted.count === 1 && !counted.capped } : null),
            blocked: !counted ? t("Counting…") : counted.count === 0 ? t("No sessions here to move") : undefined,
          }}
          onClose={() => setReview(null)}
          onConfirm={() => { setReview(null); act().moveSessionsToProjectRepoLink(link.project_id, wire); toast(t("Moving sessions into {project}", { project: projectTitle })); }}
        />
      )}
    </div>
  );
}

/** The repos and folders the viewer's own sessions sit in, as the menu offers them: read when the menu opens. */
function useCandidates(open: boolean) {
  const viewerId = useInboxStore((s) => s.currentUser?._id) as string | undefined;
  return useMemo(() => (open ? repoLinkCandidates(Object.values(useInboxStore.getState().sessions) as any[], viewerId ? String(viewerId) : null) : []), [open, viewerId]);
}

/** A remote typed or pasted in any spelling: it shows the repo key it matches, and only that key is linked. */
export function LinkByRemote({ onLink, onCancel }: { onLink: (repoKey: string) => void; onCancel: () => void }) {
  const t = useT();
  const [text, setText] = useState("");
  const key = normalizeGitRemote(text);
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (key) onLink(key); }}>
      <input autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder="git@github.com:owner/repo.git" aria-label={t("Git remote")} className="w-72 max-w-full rounded border border-sol-border bg-sol-bg px-2 py-1 font-mono text-xs text-sol-text" />
      <span className="font-mono text-xs text-sol-text-muted" data-repo-link-key>{key ?? ""}</span>
      <button type="submit" disabled={!key} className={button}>{t("Link")}</button>
      <button type="button" className={button} onClick={onCancel}>{t("Cancel")}</button>
    </form>
  );
}

export function ProjectRepoLinks({ project }: { project: { _id: string; title: string; status?: string } }) {
  const t = useT();
  const nameOf = useTargetName();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const all = useCollectionRows<ProjectRepoLinkRow>("projectRepoLinks", { sig: linkSig });
  const mine = useMemo(() => all.filter((l) => String(l.project_id) === String(project._id)), [all, project._id]);
  const heldBy = useMemo(() => new Map(all.map((l) => { const x = targetOfLink(l); return [x ? repoLinkTargetKey(x) : "", String(l.project_id)] as const; })), [all]);
  // A run's end is a time, not a data change: the clock wakes the rows when a live run goes dead (RUN_STALE_MS, shared).
  const now = useNowWhen((at) => all.map((l) => (repoLinkRunLive(l, at) ? "1" : "0")).join(""), 15_000);
  const pinned = useMemo(() => new Set(all.filter((l) => repoLinkHoldsMove(l, now)).map((l) => { const x = targetOfLink(l); return x ? repoLinkTargetKey(x) : ""; })), [all, now]);
  const projects = useInboxStore((s) => s.projects) as Record<string, { title?: string }>;
  const candidates = useCandidates(open);
  const link = (target: RepoLinkTarget) => { useInboxStore.getState().setProjectRepoLink(project._id, wireTargetOf(target)); setTyped(null); };
  return (
    <section className="flex flex-col gap-2" data-project-repo-link>
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-medium text-sol-text-muted">{t("Repo")}</h3>
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <button type="button" className={button} data-repo-link-add><Link2 className="h-3 w-3" aria-hidden />{mine.length ? t("Link another") : t("Link a repo")}</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 min-w-64 overflow-y-auto">
            {candidates.filter((c) => heldBy.get(c.key) !== String(project._id)).map((c) => {
              const shown = nameOf(c.target);
              const other = heldBy.get(c.key);
              return (
                <DropdownMenuItem key={c.key} disabled={!!other && pinned.has(c.key)} onSelect={() => link(c.target)} data-repo-link-option={c.key}>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{shown.name}</span>
                  {shown.where && <span className="text-xs text-sol-text-muted">{shown.where}</span>}
                  {other && <span className="text-xs text-sol-orange">{pinned.has(c.key) ? t("undo its move first") : t("in {project}", { project: projects[other]?.title ?? t("another project") })}</span>}
                </DropdownMenuItem>
              );
            })}
            {candidates.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => setTyped("")}>{t("Another remote…")}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {typed !== null && <LinkByRemote onLink={(repo_key) => link({ kind: "repo", repo_key })} onCancel={() => setTyped(null)} />}
      {mine.map((l) => <LinkRow key={l._id} link={l} projectTitle={project.title} takes={takesLinkedSessions(project)} now={now} />)}
    </section>
  );
}
