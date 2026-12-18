"use client";

import { useT } from "../../hooks/useI18n";
import { useRelativeTime } from "../../lib/conversationFormat";
import { deviceKind, newCountLabel, type StoppedHere } from "../../lib/stoppedHere";
import { TimelineRule } from "./sessionChrome";

/** The rule above the first row that came after the person's last view of the session, on any device. */
export function StoppedHereRule({ visit }: { visit: StoppedHere }) {
  const t = useT();
  const ago = useRelativeTime()(visit.until);
  const kind = deviceKind(visit.surface);
  const count = newCountLabel(visit);
  const where = kind
    ? t("you stopped here, {ago} on {device}", { ago, device: t(kind) })
    : t("you stopped here, {ago}", { ago });
  const text = count ? t("{where}, {count} new", { where, count }) : where;
  return (
    <div className="mt-1 mb-3" data-stopped-here>
      <TimelineRule color="var(--sol-cyan)" className="" label={text}>
        <span className="text-meta text-sol-cyan">{text}</span>
      </TimelineRule>
    </div>
  );
}
