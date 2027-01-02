"use client";
// A `cast change` command in a transcript (docs/architecture/changes.md CH13): the change it is about as its pill, live;
// one it made as its card; the task, branch and pull request it links; what it wrote (a note, a summary, why it was dropped) as text. The command and its output
// are behind a click, as every cast row's are.
import { useMemo, useState } from "react";
import { ACCENT, TYPE_ICON } from "../../../lib/entityCardAccent";
import { readCastChange } from "../../../lib/changes/castChange";
import { VEHICLE_GLYPH } from "../../../lib/changes/vehicleGlyph";
import { failureLine } from "../../../lib/modernRow";
import { useT } from "../../../hooks/useI18n";
import { EntityIdPill } from "../../EntityIdPill";
import { EntityObjectCard } from "../../EntityObjectCard";
import { pressable } from "../../ops/parts";
import { CastMutationBody } from "./castBlocks";

/** Where its code is, as the command named it. */
function Place({ kind, name }: { kind: "branch" | "pr"; name: string }) {
  const Glyph = VEHICLE_GLYPH[kind];
  return <span className="inline-flex min-w-0 max-w-full items-center gap-1 text-sol-text-muted" data-cast-change-link={kind}><Glyph className="h-3 w-3 flex-shrink-0 self-center" aria-hidden /><span className="truncate font-mono">{name}</span></span>;
}

export function CastChangeBlock({ subcommand, args, rawCmd, output, isError }: { subcommand: string; args: string; rawCmd: string; output: string; isError: boolean }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const said = useMemo(() => readCastChange(subcommand, args, output, isError), [subcommand, args, output, isError]);
  const made = subcommand === "create" ? said.changes[0] : undefined;
  const Icon = TYPE_ICON.change;
  const Task = TYPE_ICON.task;
  // The card of a change it made says these itself.
  const links = made ? null : (
    <>
      {said.task ? <EntityIdPill shortId={said.task} /> : null}
      {said.untasked ? (
        <span className="relative inline-flex self-center text-sol-text-dim" title={t("Off its task")} data-cast-change-link="untasked">
          <Task className="h-3 w-3" aria-hidden />
          <span aria-hidden className="absolute left-1/2 top-1/2 h-[1.5px] w-4 -translate-x-1/2 -translate-y-1/2 -rotate-45 bg-current" />
          <span className="sr-only">{t("Off its task")}</span>
        </span>
      ) : null}
      {said.branch ? <Place kind="branch" name={said.branch} /> : null}
      {said.pr ? <Place kind="pr" name={`${said.repository ?? ""}#${said.pr}`} /> : said.repository ? <span className="min-w-0 truncate text-sol-text-muted" data-cast-change-link="repository">{said.repository}</span> : null}
    </>
  );
  return (
    <div className="my-0.5" data-cast-change={subcommand} data-cc-row="cast" data-cc-row-tone={isError ? "error" : undefined}>
      <div className="flex items-baseline gap-1.5 text-xs cursor-pointer group flex-wrap" {...pressable(() => setExpanded(!expanded))} aria-expanded={expanded} data-cc-row-head>
        <span data-cc-row-lead className={`flex items-center gap-1 font-mono flex-shrink-0 ${ACCENT.change.text}`}>
          <Icon className="w-3 h-3 self-center" aria-hidden />
          <span data-cc-row-verb className="group-hover:underline">change{subcommand ? ` ${subcommand}` : ""}</span>
        </span>
        {made ? null : said.changes.map((id) => <EntityIdPill key={id} shortId={id} />)}
        {!said.changes.length && said.title ? <span data-cc-row-text className="text-sol-text-muted truncate">{said.title}</span> : null}
        {links}
        {said.listed != null ? <span data-cc-row-meta className="text-sol-text-dim tabular-nums">{t("{n, plural, one {# change} other {# changes}}", { n: said.listed })}</span> : null}
        {isError ? <span data-cc-row-meta className="text-sol-red/80 text-meta">{failureLine(output) || t("failed")}</span> : null}
      </div>
      {/* The card of a change it made has the summary it was given. */}
      {made ? <div className="mt-1"><EntityObjectCard refId={made} count={1} /></div> : said.wrote.length ? <CastMutationBody parts={said.wrote} accent="border-sol-cyan/25" /> : null}
      {expanded ? (
        <pre data-cc-row-detail className={`mt-1 max-h-80 overflow-auto rounded border border-sol-border/30 bg-sol-bg-inset p-2 text-meta sm:text-xs font-mono whitespace-pre-wrap ${isError ? "text-sol-red" : "text-sol-text-secondary"}`}>{`$ ${rawCmd}\n${output}`.trim()}</pre>
      ) : null}
    </div>
  );
}
