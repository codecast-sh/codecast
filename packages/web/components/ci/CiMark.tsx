"use client";
// Our own CI's verdict on one commit, and whether GitHub's CI says the same, as a link to the commit's CI page. Feeds
// and reads its own row (hooks/useCommitCi). `compact` for a list row: the state alone, and GitHub only when it
// disagrees. Draws nothing until our runner has a verdict on the commit.
import Link from "next/link";
import { Check, Loader2, Minus, X } from "lucide-react";
import { useCommitCi } from "../../hooks/useCommitCi";
import { agreement, commitCiHref, githubCi, isPartial, ourVerdict, ourWords, runTone, type Agreement, type CiTone } from "../../lib/ci/commitCi";
import "./ci.css";

export function CiGlyph({ tone }: { tone: CiTone | "skipped" | "infra" }) {
  if (tone === "running") return <Loader2 className="ci-glyph animate-spin" aria-hidden />;
  if (tone === "passed") return <Check className="ci-glyph" strokeWidth={3} aria-hidden />;
  if (tone === "failed") return <X className="ci-glyph" strokeWidth={3} aria-hidden />;
  return <Minus className="ci-glyph" strokeWidth={3} aria-hidden />;
}

const AGREE_WORDS: Record<Agreement, string> = { agree: "= GitHub", disagree: "≠ GitHub", pending: "GitHub pending", unjudged: "GitHub unjudged" };

export function CiMark({ repository, sha, compact = false }: { repository: string | null | undefined; sha: string | null | undefined; compact?: boolean }) {
  const { row } = useCommitCi(repository, sha);
  const ours = ourVerdict(row);
  if (!ours || !repository || !sha) return null;
  const gh = githubCi(row);
  const agree = agreement(ours, gh);
  const tone = runTone(ours);
  const partial = isPartial(ours);
  const words = `${partial ? "partial · " : ""}${ourWords(ours)}`;
  const title = `codecast CI ${words} on ${ours.host ?? "a runner"}${gh ? ` · GitHub CI ${runTone(gh)}` : " · no GitHub CI run"}`;
  return (
    <Link href={commitCiHref(repository, row!.sha)} className="ci-mark" data-tone={tone} data-agree={agree ?? undefined} data-compact={compact ? "" : undefined} title={title} data-ci-mark={tone}>
      <CiGlyph tone={tone} />
      <span className="ci-mark-word">{compact ? "CI" : `codecast CI ${words}`}</span>
      {agree && (!compact || agree === "disagree") ? <span className="ci-mark-vs" data-agree={agree}>{compact ? "≠ GH" : AGREE_WORDS[agree]}</span> : null}
    </Link>
  );
}
