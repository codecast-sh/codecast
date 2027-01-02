"use client";
// What a change does, and the facts of it (docs/architecture/changes.md CH12): its summary, then one line with whose it
// is, the session that wrote it, where its code is and the task it is for. A shared checkout's pass has no one summary:
// each session's own commit says its part.
import { useMemo, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, Pencil } from "lucide-react";
import { isPrivateLink, type CodeChangeWriter, type Judged } from "@codecast/shared/contracts/codeChange";
import { useT } from "../../../hooks/useI18n";
import { useTeamRosterIdentity, useViewerIdentity } from "../../../hooks/useTeamRoster";
import { isPass } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { TYPE_ICON } from "../../../lib/entityCardAccent";
import { memberAvatarUrl } from "../../../lib/liveEntities";
import { useInboxStore } from "../../../store/inboxStore";
import { OwnerAvatar } from "../../OwnersBadge";
import { MarkdownRenderer } from "../../tools/MarkdownRenderer";
import { refused } from "../../../lib/changes/refused";
import { ChangeWhere } from "../ChangeRecordHead";
import { ChangeTask } from "./ChangeTask";
import { EditableText } from "./EditableText";

const Session = TYPE_ICON.session;

/** `editing`: on a touch screen, whether its pencils are out (`onEditing` turns them). */
export function ChangeAbout({ change, settled, editing, onEditing }: { change: CodeChangeView; settled: boolean; editing: boolean; onEditing: () => void }) {
  const t = useT();
  const parts = isPass(change) && !!change.writers?.length;
  const save = (summary: string) => { useInboxStore.getState().updateCodeChange(change.short_id, { summary }).catch(refused); };
  return (
    <section className="cho-section" data-change-about={parts ? "parts" : "summary"}>
      {parts ? (
        <ul className="cho-list">{change.writers!.map((w, i) => <Part key={i} writer={w} />)}</ul>
      ) : (
        <EditableText multiline value={change.summary ?? ""} label={change.summary ? t("Edit the summary") : t("Add a summary")} className="cho-summary" onSave={save}>
          {change.summary ? <MarkdownRenderer content={change.summary} className="cho-prose cho-summary" /> : null}
        </EditableText>
      )}
      <Facts change={change} pass={parts} settled={settled} editing={editing} onEditing={onEditing} />
    </section>
  );
}

const nameOf = (w: Pick<CodeChangeWriter, "title" | "short_id">) => w.title?.trim() || w.short_id || null;

function Part({ writer: w }: { writer: Judged<CodeChangeWriter> }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (isPrivateLink(w)) return <li className="cho-row" data-change-part="unseen"><i className="cho-dot" data-state="unseen" aria-hidden />{t("Private session")}</li>;
  const name = nameOf(w) ?? t("a session");
  return (
    <li data-change-part={w.conversation_id}>
      <div className="cho-row">
        <i className="cho-dot" data-state={w.state} aria-hidden />
        {w.commit_subject ? <span className="cho-cut">{w.commit_subject}</span> : null}
        <Link href={`/conversation/${w.conversation_id}`} className={w.commit_subject ? "cho-dim cho-cut" : "cho-cut"}>{name}</Link>
        {w.path_count ? (
          <button type="button" className="cho-aside cho-count" aria-expanded={open} onClick={() => setOpen(!open)}>
            {t("{count, plural, one {# file} other {# files}}", { count: w.path_count })}<ChevronRight className="cho-chevron" aria-hidden />
          </button>
        ) : null}
      </div>
      {open ? (
        <ul className="cho-paths">
          {w.paths.map((p) => <li key={p}><code>{p}</code></li>)}
          {w.path_count > w.paths.length ? <li>{t("and {count} more", { count: w.path_count - w.paths.length })}</li> : null}
        </ul>
      ) : null}
    </li>
  );
}

/** Whose it is, the sessions that wrote it (a pass has named them already), where its code is and the task it is for. */
function Facts({ change, pass, settled, editing, onEditing }: { change: CodeChangeView; pass: boolean; settled: boolean; editing: boolean; onEditing: () => void }) {
  const t = useT();
  const writers = pass ? [] : change.writers ?? [];
  return (
    <div className="cho-facts">
      {change.owner ? <Owner id={change.user_id} name={change.owner} /> : null}
      {writers.map((w, i) => <Writer key={i} writer={w} title={change.title} />)}
      <ChangeWhere change={change} links />
      <ChangeTask change={change} settled={settled} />
      {/* A pointer finds each pencil beside its words; a finger turns them on here. */}
      <button type="button" className="cho-quiet cho-touch-edit" aria-pressed={editing} onClick={onEditing} data-change-touch-edit>
        {editing ? <Check aria-hidden /> : <Pencil aria-hidden />}<span>{editing ? t("Done") : t("Edit")}</span>
      </button>
    </div>
  );
}

/** The person it is by, with the face the team's roster holds for them. */
function Owner({ id, name }: { id: string; name: string }) {
  const roster = useTeamRosterIdentity();
  const viewer = useViewerIdentity();
  const image = useMemo(() => memberAvatarUrl(roster.find((m) => m._id === id) ?? (viewer?._id === id ? viewer : null)), [roster, viewer, id]);
  return <span className="cho-fact" data-change-owner><OwnerAvatar name={name} image={image} /><span>{name}</span></span>;
}

/** A session it came from: its mark, its state and its name, or its id where the change has the same name. */
function Writer({ writer: w, title }: { writer: Judged<CodeChangeWriter>; title: string }) {
  const t = useT();
  if (isPrivateLink(w)) return <span className="cho-fact" data-change-writer="unseen"><Session aria-hidden />{t("Private session")}</span>;
  const name = nameOf(w) ?? t("a session");
  const same = name.toLowerCase() === title.trim().toLowerCase();
  return (
    <span className="cho-fact" data-change-writer={w.conversation_id}>
      <Link href={`/conversation/${w.conversation_id}`} className="cho-writer" title={name} aria-label={same ? t("Its session, {name}", { name }) : undefined}>
        <span className="cho-writer-mark"><Session aria-hidden /><i className="cho-dot" data-state={w.state} aria-hidden /></span>
        <span className="cho-cut">{same ? w.short_id ?? name : name}</span>
      </Link>
    </span>
  );
}
