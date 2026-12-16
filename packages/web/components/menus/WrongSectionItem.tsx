"use client";

import * as React from "react";
import { Check, Flag, MessageSquare } from "lucide-react";
import type { InboxBucket } from "@codecast/shared/contracts";
import { CtxItem, CtxLabel, CtxSeparator, CtxSub, CtxSubContent, CtxSubTrigger } from "../ui/context-menu";
import { useT } from "../../hooks/useI18n";
import { useInboxStore, type InboxSession } from "../../store/inboxStore";
import { WRONG_SECTION_CHOICES, reportWrongSection, sectionName, sitsIn, wrongSectionDestination } from "../../lib/wrongSectionReport";

function SectionRows({ current, onPick }: { current: InboxBucket; onPick: (bucket: InboxBucket) => void }) {
  return (
    <>
      {WRONG_SECTION_CHOICES.map((c) => (
        <CtxItem
          key={c.bucket}
          disabled={c.bucket === current}
          trailing={c.bucket === current ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
          onSelect={() => onPick(c.bucket)}
        >
          {c.label}
        </CtxItem>
      ))}
    </>
  );
}

/** "Wrong section…": report that the sidebar put this row in the wrong
 *  section by picking the one it belongs in (lib/wrongSectionReport). Once a
 *  destination is remembered a pick sends at once; the nested row takes a
 *  note or a different destination. */
export function WrongSectionItem({ session }: { session: InboxSession }) {
  const t = useT();
  // One-shot snapshots: the menu reads where the row sits as it opened.
  const current = React.useMemo(() => sitsIn(session).bucket, [session]);
  // Questions, Pinned and New are not choices, so no row can carry the mark: name it instead.
  const offChoices = !WRONG_SECTION_CHOICES.some((c) => c.bucket === current);
  const remembered = React.useMemo(() => wrongSectionDestination(), []);
  return (
    <CtxSub>
      <CtxSubTrigger icon={Flag}>{t("Wrong section…")}</CtxSubTrigger>
      <CtxSubContent className="min-w-[200px]">
        {offChoices && <CtxLabel>{t("Now in {section}", { section: sectionName(current) })}</CtxLabel>}
        <CtxLabel>{t("Belongs in")}</CtxLabel>
        <SectionRows current={current} onPick={(b) => reportWrongSection(session, b)} />
        {remembered && (
          <>
            <CtxSeparator />
            <CtxSub>
              <CtxSubTrigger icon={MessageSquare}>{t("With a note or elsewhere…")}</CtxSubTrigger>
              <CtxSubContent className="min-w-[200px]">
                <SectionRows current={current} onPick={(b) => reportWrongSection(session, b, { choose: true })} />
              </CtxSubContent>
            </CtxSub>
          </>
        )}
      </CtxSubContent>
    </CtxSub>
  );
}

/** The same item for a menu that knows only the conversation (the open
 *  conversation's header menu): the sidebar's row for it, when it has one. */
export function WrongSectionItemFor({ conversationId }: { conversationId: string }) {
  // Read once as the menu opens, like the item's own snapshots.
  const session = React.useMemo(() => useInboxStore.getState().sessions[conversationId], [conversationId]);
  return session ? <WrongSectionItem session={session} /> : null;
}
