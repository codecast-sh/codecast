"use client";
// /changes/chg-N: one code change, from its first edit to live (docs/architecture/changes.md CH12). The person came to see
// where it is and do the one thing it needs from them, so that comes first: the head with its now, the card that waits on
// them, what it is, the track, the code. Everything is read from the store (hooks/useCodeChanges), so a server without
// these functions, or a reader who may not have them, meets an honest screen. Its parts are in components/changes/object.
import { useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import { policyTeamOf } from "@codecast/shared/contracts";
import { entityRoute } from "@codecast/shared/entities";
import { useChangeAct } from "../../hooks/useChangeAct";
import { useChangeDeploys } from "../../hooks/useChangeDeploys";
import { useChangeRun } from "../../hooks/useChangeRun";
import { useChangeReader, useCodeChange } from "../../hooks/useCodeChanges";
import { useT } from "../../hooks/useI18n";
import { useScrolledPast } from "../../hooks/useScrolledPast";
import { useIsModernStyle } from "../../hooks/useVisualStyle";
import { cardToAnswer, replyTo } from "../../lib/changes/page";
import { codeChangeLifecycle, settledCodeChange, type CodeChangeView } from "../../lib/changes/record";
import { TYPE_ICON } from "../../lib/entityCardAccent";
import { Mark } from "../Mark";
import { BackControl } from "../nav/BackControl";
import { ShareControl } from "../ShareControl";
import { usePaneStripSlot } from "../stage/paneStripSlot";
import { Button } from "../ui/button";
import { EmptyState } from "../ui/empty-state";
import { PageFrame, PageHeader } from "../ui/page-header";
import { Skeleton, SkeletonRows } from "../ui/skeleton";
import { ChangeAbout } from "./object/ChangeAbout";
import { ChangeCodeSection } from "./object/ChangeCodeSection";
import { ChangeHead } from "./object/ChangeHead";
import { ChangeReply } from "./object/ChangeReply";
import { ChangeStages } from "./object/ChangeStages";
import { ChangeWaiting } from "./object/ChangeWaiting";
import { DropChange } from "./object/DropChange";
import { SharedWords } from "./object/SharedWords";
import "../ship/ship.css";
import "./object/changeObject.css";

const LIST = "/changes";
const Glyph = TYPE_ICON.change;

export default function ChangeObjectPage({ id }: { id: string }) {
  // A second try is a fresh read: the page mounts again.
  const [tries, setTries] = useState(0);
  return <ChangeRead key={tries} id={id.toLowerCase()} retry={() => setTries((n) => n + 1)} />;
}

function ChangeRead({ id, retry }: { id: string; retry: () => void }) {
  const t = useT();
  const { change: held, ready, refused, error } = useCodeChange(id);
  // With its own read failed, what an earlier one said of a run, a card or a deploy is as old as that read.
  const change = useMemo(() => (held && error ? settledCodeChange(held) : held), [held, error]);
  if (change) return <ChangeBody change={change} live={ready} settled={ready || !!error} retry={retry} />;
  return (
    <Frame name={id}>
      {refused ? <EmptyState icon={Glyph} title={t("No change {id} you can see", { id })} action={<Button asChild size="sm"><Link href={LIST}>{t("All changes")}</Link></Button>} />
        : error ? <EmptyState icon={AlertTriangle} title={t("This change didn't load")} action={{ label: t("Try again"), onClick: retry }} />
        : <Cold />}
    </Frame>
  );
}

type FrameProps = { name: string; /** The change's own title, and where the page draws it. */ title?: string; titleRef?: RefObject<HTMLElement | null>; actions?: ReactNode; share?: ReactNode; children: ReactNode };

/**
 * The page's chrome: what it is in words and its glyph, its id, the way up to the list, and what can be done to it. A
 * bar names the change itself once its own title has scrolled away, and in a pane's strip, which is that pane's name.
 */
function Frame({ name, title, titleRef, actions, share, children }: FrameProps) {
  const t = useT();
  const kind = t("Change");
  const inStrip = usePaneStripSlot() !== undefined;
  const none = useRef<HTMLElement>(null);
  const past = useScrolledPast(titleRef ?? none, useIsModernStyle() && !!title);
  const glyph = <Mark id="entity.change"><Glyph className="size-4 cho-glyph" aria-hidden /></Mark>;
  const short = <span className="cho-id text-meta text-sol-text-dim" data-change-id>{name}</span>;
  return (
    <PageFrame
      legacyScroll="h-full overflow-y-auto"
      legacyColumn="cho cho-col"
      column="cho cho-col"
      rootProps={{ "data-change-page": name }}
      legacyColumnProps={{ "data-change-page": name }}
      header={
        <PageHeader
          title={title && (inStrip || past) ? title : kind}
          glyph={glyph}
          status={short}
          place={[{ label: t("Changes"), href: LIST }]}
          back={<BackControl compact divider fallback={{ label: t("Changes"), href: LIST }} />}
          actions={actions}
          share={share}
          legacy={
            <header className="cho-top">
              <Link href={LIST} className="cho-back"><ArrowLeft aria-hidden />{t("Changes")}</Link>
              <span className="cho-kind">{glyph}<b>{kind}</b>{short}</span>
              <span className="cho-tools">{actions}{share}</span>
            </header>
          }
        />
      }
    >
      {children}
    </PageFrame>
  );
}

/** `live`: its own read stands. Without it the page keeps what it holds and offers nothing that acts on it. */
function ChangeBody({ change, live, settled, retry }: { change: CodeChangeView; live: boolean; settled: boolean; retry: () => void }) {
  const read = useChangeRun(change);
  const reader = useChangeReader();
  const lifecycle = useMemo(() => codeChangeLifecycle(change, { ...reader, ...read.said }, { spoken: read.spoken }), [change, reader, read.said, read.spoken]);
  const now = lifecycle?.now ?? null;
  const card = now?.action === "answer" ? cardToAnswer(change, read.ask) : null;
  const deploys = useChangeDeploys(change, now, read.steps);
  const act = useChangeAct({ change, now, read, deploys, card, live });
  const to = replyTo(change);
  const title = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  // Modern's bar holds the page's h1; a pane's strip and Classic's top line hold none.
  const modern = useIsModernStyle();
  const strip = usePaneStripSlot();
  const barred = modern && strip === undefined;
  // Everything beyond the record comes with its own read.
  const whole = change.runs !== undefined;
  return (
    <Frame name={change.short_id} title={change.title} titleRef={title} actions={whole && live ? <DropChange change={change} /> : null} share={<Share change={change} />}>
      <article className="cho-body" data-change-object={change.short_id} data-editing={editing ? "" : undefined}>
        <ChangeHead change={change} lifecycle={lifecycle} act={act} live={live} titleRef={title} heading={barred ? "h2" : "h1"} />
        {card ? <ChangeWaiting id={card} /> : null}
        <ChangeAbout change={change} settled={settled} editing={editing} onEditing={() => setEditing(!editing)} />
        {whole && lifecycle ? <ChangeStages change={change} lifecycle={lifecycle} read={read} deploys={deploys} act={act} /> : null}
        {whole ? <ChangeCodeSection change={change} /> : settled ? <Unread retry={retry} /> : <SkeletonRows rows={5} rowClassName="h-7" />}
        {to ? <ChangeReply to={to} change={change} /> : null}
      </article>
    </Frame>
  );
}

/** Nothing held yet: the page's own shape, so it fills in where it stands. */
function Cold() {
  const t = useT();
  return (
    <div role="status" aria-label={t("Loading")} className="cho-cold">
      <Skeleton className="h-6 w-3/5" />
      <Skeleton className="h-4 w-24" />
      <Skeleton className="mt-2 h-4 w-11/12" />
      <Skeleton className="h-3 w-2/5" />
      <div className="cho-cold-track">{[0, 1, 2, 3, 4].map((n) => <Skeleton key={n} className="h-[5px]" />)}</div>
      <SkeletonRows rows={4} rowClassName="h-6" />
    </div>
  );
}

/** The record is held and the rest of it could not be read. */
function Unread({ retry }: { retry: () => void }) {
  const t = useT();
  return <EmptyState size="inline" icon={AlertTriangle} title={t("The rest of this change didn't load")} action={{ label: t("Try again"), onClick: retry }} />;
}

function Share({ change }: { change: CodeChangeView }) {
  return (
    <ShareControl
      label="change"
      path={entityRoute("change", change.short_id)!}
      copyId={change.short_id}
      publicShare={{ kind: "change", id: change._id, token: change.share_token, team: policyTeamOf("code_changes", change as any) }}
      // Exactly the words anyone with the link will read (CH14).
      linkExtra={<SharedWords change={change} />}
    />
  );
}
