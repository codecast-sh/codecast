"use client";
// A change's attempts, from the page of one of them (docs/architecture/changes.md CH12): each with how it went, newest
// first, and a press opens it. One the reader may not see keeps its number and says only whether it goes on. Nothing to
// choose from draws nothing.
import { useRouter } from "next/navigation";
import { Check, ChevronsUpDown } from "lucide-react";
import type { RunAttempt } from "../../lib/changes/attempt";
import { runOutcome, type ReportRun } from "../../lib/line/runReport";
import { runHref } from "../../lib/decisionLinks";
import { useT } from "../../hooks/useI18n";
import { outcomeToneClass } from "../line/RunReport";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";

export function AttemptMenu({ attempt, run }: { attempt: RunAttempt; run: string }) {
  const t = useT();
  const router = useRouter();
  if (attempt.all.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" data-attempt-menu={attempt.all.length} aria-label={t("Other attempts")} title={t("Other attempts")} className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-[5px] text-sol-text-dim transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-sol-bg-alt hover:text-sol-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sol-cyan">
          <ChevronsUpDown className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-80 max-w-[calc(100vw-2rem)]">
        {attempt.all.map((a) => {
          const here = a.run?._id === run;
          const went = a.run ? runOutcome(a.run as unknown as ReportRun, null, undefined, true) : null;
          return (
            <DropdownMenuItem key={a.n} disabled={!a.run} aria-current={here ? "page" : undefined} data-attempt={a.n} className="items-start gap-2" onSelect={() => { if (a.run && !here) router.push(runHref(a.run._id)); }}>
              <span className="w-5 shrink-0 text-right tabular-nums text-sol-text-dim">{a.n}</span>
              <span className={went && a.n === attempt.of ? outcomeToneClass(went.tone) : "text-sol-text-muted"}>{went ? went.text : !a.run && a.live ? t("A private attempt, still going") : t("A private attempt, ended")}</span>
              {here ? <Check className="ml-auto size-3.5 shrink-0" aria-hidden /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
