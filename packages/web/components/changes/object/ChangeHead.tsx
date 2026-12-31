"use client";
// The top of a change's page (docs/architecture/changes.md CH12): what it is called with the one thing to do about it,
// and under that where it stands, since when, and what a later change did to it.
import type { RefObject } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { deployElapsed, nowElapsed, sentence, type Lifecycle } from "@codecast/shared/changeLifecycle";
import { isPrivateLink } from "@codecast/shared/contracts/codeChange";
import { entityRoute } from "@codecast/shared/entities";
import { useNowWhen } from "../../../hooks/useCoarseNow";
import { TextWithMentions } from "../../EntityIdPill";
import type { ChangeAct } from "../../../hooks/useChangeAct";
import { useT } from "../../../hooks/useI18n";
import { LATER_WORD, laterOf, nextOf, settledTime } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { refused } from "../../../lib/changes/refused";
import { STAGE_GLYPH } from "../../../lib/changes/stageGlyph";
import { commitPageHref } from "../../../lib/repoView";
import { useInboxStore } from "../../../store/inboxStore";
import { ShipAgainButton } from "../../line/widgets/RunThroughFlow";
import { MergeMenu } from "../../pr/PRActions";
import { ResumeAtPress } from "../../ship/Journey";
import { Button, buttonVariants } from "../../ui/button";
import { ChangeClosedNote } from "../ChangeRecordHead";
import { EditableText } from "./EditableText";
import { When } from "./When";

type Head = {
  change: CodeChangeView;
  lifecycle: Lifecycle | null;
  act: ChangeAct | null;
  /** The change's own read stands: a clock may run on it. */
  live: boolean;
  titleRef?: RefObject<HTMLDivElement | null>;
  /** h2 under a bar that holds the page's h1. */
  heading?: "h1" | "h2";
};

export function ChangeHead({ change, lifecycle, act, live, titleRef, heading: Heading = "h1" }: Head) {
  const t = useT();
  return (
    <div className="cho-head">
      <div className="cho-title-row">
        <div ref={titleRef} className="min-w-0">
          <EditableText value={change.title} label={t("Edit the title")} className="cho-title" onSave={(title) => { useInboxStore.getState().updateCodeChange(change.short_id, { title }).catch(refused); }}>
            <Heading className="cho-title" data-change-title>{change.title}</Heading>
          </EditableText>
        </div>
        {lifecycle ? <span className="cho-act"><ActPress act={act} change={change} /></span> : null}
      </div>
      {lifecycle ? (
        <div className="cho-now-row">
          <ChangeNow change={change} lifecycle={lifecycle} live={live} />
          <Later change={change} word={lifecycle.now.word} />
        </div>
      ) : null}
      <Next change={change} />
      <ChangeClosedNote change={change} />
    </div>
  );
}

function ChangeNow({ change, lifecycle, live }: { change: CodeChangeView; lifecycle: Lifecycle; live: boolean }) {
  const t = useT();
  const { now } = lifecycle;
  const elapsed = nowElapsed(now, useNowWhen((at) => nowElapsed(now, at) ?? "", 15_000));
  const settled = settledTime(change, now);
  const Glyph = STAGE_GLYPH[now.state];
  return (
    <span className="cho-now" role="status" data-tone={now.tone} data-change-now={now.word}>
      {Glyph ? <Glyph aria-hidden strokeWidth={2.5} /> : null}
      <b>{sentence(t(now.word))}</b>
      {/* What happens next to a stopped one has a line of its own under this, with the session's link. */}
      {now.detail && !nextOf(change) ? <span>{now.detail}</span> : null}
      {/* Off the live region's words: a clock read aloud every minute says nothing new. */}
      {elapsed && live ? <time aria-hidden>{elapsed}</time> : null}
      {settled ? <span className="cho-since" data-change-settled aria-hidden><When at={settled.at} />{settled.took ? <span>{t("took {time}", { time: deployElapsed(settled.took) })}</span> : null}</span> : null}
    </span>
  );
}

/** What happens next to one whose run stopped, and the session that has it. */
function Next({ change }: { change: CodeChangeView }) {
  const next = nextOf(change);
  if (!next) return null;
  const { why, session } = next;
  return (
    <p className="cho-later" data-change-next>
      {session ? <Link href={`/conversation/${session.conversation_id}`} className="cho-link" title={session.title ?? undefined}>{why}<ChevronRight aria-hidden /></Link> : <TextWithMentions text={why} bareIds />}
    </p>
  );
}

/** What a later change did to it. Where the now is that very word, only by which. */
function Later({ change, word }: { change: CodeChangeView; word: string }) {
  const t = useT();
  return (
    <>
      {laterOf(change).map((l, i) => {
        const by = l.change;
        return (
          <span key={`${l.kind}-${i}`} className="cho-later" data-change-later={l.kind}>
            {l.kind === word ? t("by") : t(LATER_WORD[l.kind])}{" "}
            {by && !isPrivateLink(by) ? <Link href={entityRoute("change", by.short_id)!} title={by.title}><span className="cho-id">{by.short_id}</span> {by.title}</Link>
              : by ? t("a private change")
              : l.sha ? change.repository ? <Link href={commitPageHref(change.repository, l.sha)}><code>{l.sha.slice(0, 7)}</code></Link> : <code>{l.sha.slice(0, 7)}</code>
              : t("a later change")}
          </span>
        );
      })}
    </>
  );
}

/** The now's one action (hooks/useChangeAct), as the page's one filled button. */
function ActPress({ act, change }: { act: ChangeAct | null; change: CodeChangeView }) {
  const face = buttonVariants({ variant: "primary", size: "sm" });
  switch (act?.kind) {
    case "link": return <Button asChild size="sm" variant="primary"><Link href={act.href} data-change-act={act.act}>{act.label}</Link></Button>;
    case "resume": return <ResumeAtPress runId={act.run} resume={act.resume} className={face} />;
    case "ship_again": return <ShipAgainButton flow={act.flow} conversationId={act.writer.conversation_id} sessionTitle={act.writer.title ?? change.title} change={change.short_id} primary className={face} />;
    case "merge": return <MergeMenu pr={act.pr} primary />;
    default: return null;
  }
}
