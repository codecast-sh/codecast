"use client";
// The changes a session shipped or wrote part of, in its Ship panel (docs/architecture/changes.md CH13), less the ones
// the panel already names. A checkout's pass that carried this session's edits is found here, though another
// session pressed Ship. Mounted only while the panel is open: no session header reads it otherwise.
import { useMemo } from "react";
import { useT } from "../../hooks/useI18n";
import { useSessionCodeChanges } from "../../hooks/useCodeChanges";
import { RecordRows } from "../changes/RecordRow";
import "./runSubject.css";

const NONE: ReadonlyArray<string> = [];

export function SessionChanges({ conversationId, except = NONE }: { conversationId: string; except?: ReadonlyArray<string> }) {
  const t = useT();
  const { changes } = useSessionCodeChanges(conversationId);
  const rows = useMemo(() => changes.filter((c) => !except.includes(c.short_id)), [changes, except]);
  if (!rows.length) return null;
  const heading = except.length ? t("Other changes") : t("Changes");
  return (
    <section className="shp-changes" data-session-changes={rows.length}>
      <h3>{heading}</h3>
      <RecordRows changes={rows} label={heading} />
    </section>
  );
}
