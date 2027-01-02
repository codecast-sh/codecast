"use client";
// How a change with a record names itself (docs/architecture/changes.md CH3): what it changes, `chg-N`, where its code
// is, and the task it is for. `was`: the task that carried its run before changes had ids, for a link that still names
// that task.
import { useContext, type ReactNode } from "react";
import Link from "next/link";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import { entityRoute } from "@codecast/shared/entities";
import { vehicleName } from "@codecast/shared/changeLifecycle";
import { TYPE_ICON } from "../../lib/entityCardAccent";
import { changeVehicle } from "../../lib/changes/reference";
import { commitPageHref, prPageHref } from "../../lib/repoView";
import { MONO_VEHICLE, VEHICLE_GLYPH } from "../../lib/changes/vehicleGlyph";
import type { CodeChangeView } from "../../lib/changes/record";
import { HoverCardClose } from "../../lib/hoverCardsOff";
import { useT } from "../../hooks/useI18n";
import { cn } from "../../lib/utils";
import { Mark } from "../Mark";
import "./changeRecord.css";

/**
 * Where its code is: the repository, then the branch, pull request or commit. A branch says its pull request too, and one
 * the reader may not see is said to exist, with no number. `links`: each opens its own page (the change's page, where
 * nothing else on screen does).
 */
export function ChangeWhere({ change, links = false }: { change: CodeChangeView; links?: boolean }) {
  const t = useT();
  const v = changeVehicle(change);
  const Glyph = v ? VEHICLE_GLYPH[v.kind] : null;
  const repo = change.repository;
  if (!v && !repo) return null;
  const hidden = !!change.pr && isPrivateLink(change.pr);
  const to = (href: string | null, words: ReactNode) => (links && href ? <Link href={href}>{words}</Link> : words);
  const pull = (n: number) => (hidden ? t("a private pull request") : to(repo ? prPageHref(repo, n) : null, `#${n}`));
  const pr = v?.kind === "branch" ? v.pr : null;
  return (
    <span className="chr-where">
      {repo ? <span className="chr-cut">{repo}</span> : null}
      {v && Glyph ? <span className="chr-vehicle"><Glyph aria-hidden /><span className="chr-cut" data-mono={MONO_VEHICLE[v.kind] ? "" : undefined}>{v.kind === "pr" ? pull(v.number) : v.kind === "commit" ? to(repo ? commitPageHref(repo, v.sha) : null, vehicleName(v)) : vehicleName(v)}</span></span> : null}
      {pr ? <span className="chr-vehicle"><VEHICLE_GLYPH.pr aria-hidden /><span>{pull(pr)}</span></span> : null}
    </span>
  );
}

/** What the person who closed it said, or nothing. */
export function ChangeClosedNote({ change, className }: { change: CodeChangeView; className?: string }) {
  const note = change.closed_note?.trim();
  return note ? <p className={cn("chr-note", className)} data-change-closed-note>{note}</p> : null;
}

/** The task it is for, as one row. A task the reader may not see is said to exist and nothing else. */
export function ChangeTaskRow({ change, onOpen }: { change: CodeChangeView; onOpen?: (e: React.MouseEvent) => void }) {
  const t = useT();
  const close = useContext(HoverCardClose);
  const task = change.task;
  if (!task) return null;
  return (
    <span className="chr-task">
      <span>{t("For")}</span>
      {isPrivateLink(task) ? <span>{t("a private task")}</span> : <Link href={entityRoute("task", task.short_id)!} onClick={(e) => { onOpen?.(e); close?.(); }}><span className="chr-id">{task.short_id}</span>{task.title && task.title !== change.title ? ` ${task.title}` : null}</Link>}
    </span>
  );
}

export function ChangeRecordHead({ change, was, onOpen }: { change: CodeChangeView; was?: string | null; onOpen?: (e: React.MouseEvent) => void }) {
  const t = useT();
  const Icon = TYPE_ICON.change;
  return (
    <div className="chr-head">
      <Link href={entityRoute("change", change.short_id)!} onClick={onOpen} className="chr-title">
        <Mark id="entity.change"><Icon aria-hidden /></Mark>
        <span>{change.title}</span>
      </Link>
      <div className="chr-line">
        <span className="chr-id">{change.short_id}</span>
        {was ? <span className="chr-was">{t("was {id}", { id: was })}</span> : null}
        <ChangeWhere change={change} />
      </div>
      <ChangeTaskRow change={change} />
      {change.summary ? <p className="chr-summary">{change.summary}</p> : null}
    </div>
  );
}
