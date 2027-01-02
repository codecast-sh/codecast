// The sentences of a change's journey (docs/architecture/changes.md CH3) that its lifecycle has no fact for and its record
// does: who wrote it and how much, and what the stage that holds it now is waiting on. It words no status. Pure, relative
// imports only.
import type { TranslateFn } from "@codecast/shared/i18n";
import { isPrivateLink, type CodeChangeDecision } from "@codecast/shared/contracts/codeChange";
import type { ChangeStageId, Lifecycle } from "@codecast/shared/changeLifecycle";
import { attemptsOf, seen } from "./page";
import type { CodeChangeView } from "./record";

const firstLine = (text: string) => text.split("\n").find((l) => l.trim())?.trim() ?? null;

/** `3 sessions · 9 files`. A session the reader may not see counts, and its files are not told. */
function wrote(change: CodeChangeView, t: TranslateFn): string | null {
  const writers = change.writers ?? [];
  if (!writers.length) return null;
  const files = writers.reduce((n, w) => n + (isPrivateLink(w) ? 0 : w.path_count), 0);
  return [t("{n, plural, one {# session} other {# sessions}}", { n: writers.length }), files ? t("{n, plural, one {# file} other {# files}}", { n: files }) : null].filter(Boolean).join(" · ");
}

/** What the now is about: the question on its card, what is being fixed, or what passed before the review. */
function about(change: CodeChangeView, lifecycle: Lifecycle, t: TranslateFn): string | null {
  const { now } = lifecycle;
  const card = seen<CodeChangeDecision>(change.decision);
  if (card && (now.action === "answer" || now.state === "waiting") && (now.stage === "land" || now.stage === "check")) return card.question;
  if (now.action === "session") {
    const open = (change.findings ?? []).filter((f) => !f.resolved && !f.disposition);
    return open.length === 1 ? firstLine(open[0].content) : open.length ? t("{n, plural, one {# finding} other {# findings}} to fix", { n: open.length }) : null;
  }
  return now.stage === "check" && now.state === "active" && attemptsOf(change).speaks?.ci_verdict?.green ? t("CI passed") : null;
}

/** The lifecycle with those lines on its stages. A line it already has keeps its words, after who wrote it. */
export function withJourneyLines(lifecycle: Lifecycle, change: CodeChangeView, t: TranslateFn): Lifecycle {
  const add: Partial<Record<ChangeStageId, string | null>> = {};
  const now = lifecycle.stages.find((s) => s.id === lifecycle.now.stage);
  if (now && !now.line) add[now.id] = about(change, lifecycle, t);
  const by = wrote(change, t);
  const work = lifecycle.stages.find((s) => s.id === "work");
  // Who wrote it is a record of Work: "nobody recorded this" is not said beside it.
  if (by) add.work = [by, add.work ?? (work?.state === "unknown" ? null : work?.line)].filter(Boolean).join(" · ");
  return { ...lifecycle, stages: lifecycle.stages.map((s) => (add[s.id] ? { ...s, line: add[s.id]! } : s)) };
}
