"use client";
// `chg-N` alone on its line (docs/architecture/changes.md CH13): what it changes, where it stands, and the one thing it
// needs. A card that waits on the viewer is answered here. Opened, it is the whole journey. A change nothing has read
// yet, or that the reader may not see, keeps its plain id.
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import { entityRoute } from "@codecast/shared/entities";
import { ACCENT, TYPE_ICON } from "../../lib/entityCardAccent";
import { nowTicks } from "../../lib/changes/lifecycle";
import { codeChangeSettledAt, type CodeChangeView } from "../../lib/changes/record";
import { relativeTime } from "../../lib/entityDisplay";
import { useChangeCard } from "../../hooks/useChangeCard";
import { useT } from "../../hooks/useI18n";
import { CardMarkdown } from "../EntityCardRows";
import { EntityObjectCard, ObjectCardFrame } from "../EntityObjectCard";
import { Mark } from "../Mark";
import { ChangeAction, ChangeChip, ChangeEnd, ChangeJourney } from "./ChangeChip";
import { ChangeTaskRow, ChangeWhere } from "./ChangeRecordHead";
import "./changeRecord.css";

export function ChangeObjectCard({ change, count = 1, was, to }: { change: CodeChangeView; count?: number; was?: string | null; to?: string }) {
  const t = useT();
  const { lifecycle, whole, links, writers } = useChangeCard(change);
  const Icon = TYPE_ICON.change;
  const href = to ?? entityRoute("change", change.short_id)!;
  const card = lifecycle?.now.action === "answer" && change.decision && !isPrivateLink(change.decision) ? change.decision.short_id : null;
  // One time to a card: the state's own while it ticks.
  const ended = lifecycle && whole && nowTicks(lifecycle.now) ? null : codeChangeSettledAt(change);
  const note = change.closed_note?.trim() || null;
  const facts = (
    <div className="chr-line">
      <ChangeWhere change={change} />
      {/* A press on the link is not one on the card, which would unfold under it. */}
      <ChangeTaskRow change={change} onOpen={(e) => e.stopPropagation()} />
    </div>
  );
  const ask = card ? <div className="chr-ask" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}><EntityObjectCard refId={card} count={1} /></div> : null;
  const act = links.action?.href ? <ChangeAction action={links.action} onClick={(e) => e.stopPropagation()} /> : null;
  return (
    <ObjectCardFrame
      accent={ACCENT.change}
      count={count}
      ariaLabel={[`${t("Change")}: ${change.title}`, lifecycle && t(lifecycle.now.word), lifecycle?.now.detail].filter(Boolean).join(", ")}
      href={href}
      openLabel={t("Open change")}
      kind="change"
      footerId={change.short_id}
      copyRef={change.short_id}
      resolved
      served
      header={{
        icon: <Mark id="entity.change"><Icon className={`h-3.5 w-3.5 ${ACCENT.change.text}`} /></Mark>,
        title: change.title,
        // Opened, the journey says where it stands and the foot says its id: the strip keeps neither.
        meta: (expanded) => expanded && !was ? null : (
          <div className="chr-meta">
            {!lifecycle || expanded ? null : whole ? <ChangeChip lifecycle={lifecycle} bare hover={false} /> : <ChangeEnd at={{ draws: "end", lifecycle }} words />}
            {expanded ? null : <span className="chr-id">{change.short_id}</span>}
            {was ? <span className="chr-was">{t("was {id}", { id: was })}</span> : null}
          </div>
        ),
        timeAgo: ended ? relativeTime(ended) : null,
      }}
      snippet={(
        <div className="chr-body">
          {note ? <p className="chr-note line-clamp-3">{note}</p> : null}
          {change.summary ? <p className={count > 1 || note ? "line-clamp-2" : "line-clamp-3"}>{change.summary}</p> : null}
          {facts}
          {count > 1 ? act : ask ?? act}
        </div>
      )}
      detail={(
        <div className="chr-body chr-card">
          {change.summary ? <CardMarkdown content={change.summary} /> : null}
          {facts}
          {ask}
          {lifecycle ? <ChangeJourney lifecycle={lifecycle} links={ask ? { ...links, action: null } : links} stages={whole} writers={writers} head={<></>} note={note} /> : null}
        </div>
      )}
    />
  );
}
