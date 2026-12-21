"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Logo } from "@/components/Logo";
import { usePageMeta } from "../../pageMeta";
import { SOL } from "../../blog/blogChrome";
import { SiteMarkdown } from "../../content/SiteMarkdown";
import { readingMinutes } from "../../content/markdownText";
import { FigureStyles } from "../../blog/figureKit";
import { GUIDES, formatGuideDate, getGuide, type Guide } from "./guides";
import { getGuideContent } from "./guideContent";
import { GuideCard } from "./GuideCard";
import { guideFigure } from "./figures";
import { agentFeatureHref } from "@/lib/agentFeatureHref";

function GuideNav() {
  return (
    <nav
      className="backdrop-blur-sm sticky top-0 z-50"
      style={{ borderBottom: `1px solid ${SOL.base2}`, backgroundColor: "rgba(253,246,227,0.85)" }}
    >
      <div className="max-w-[90rem] mx-auto px-6 py-3 flex items-center justify-between">
        <div className="flex items-center gap-6">
          <Link href="/">
            <Logo size="md" className="[--logo-c:#444444] text-[#002b36]" />
          </Link>
          <div className="hidden md:flex items-center gap-1">
            <span style={{ color: SOL.base01 }}>/</span>
            <Link href="/documentation" className="font-mono text-sm font-medium" style={{ color: SOL.base00 }}>
              docs
            </Link>
            <span style={{ color: SOL.base01 }}>/</span>
            <span className="font-mono text-sm font-medium" style={{ color: SOL.base03 }}>guides</span>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <Link href="/documentation" className="font-medium text-sm px-3 py-1.5 hidden sm:block" style={{ color: SOL.base00 }}>
            Docs
          </Link>
          <Link href="/changelog" className="font-medium text-sm px-3 py-1.5 hidden sm:block" style={{ color: SOL.base00 }}>
            Changelog
          </Link>
          <Link href="/blog" className="font-medium text-sm px-3 py-1.5 hidden sm:block" style={{ color: SOL.base00 }}>
            Blog
          </Link>
          <Link href="/signup">
            <Button className="font-medium text-white text-sm" style={{ backgroundColor: SOL.base03 }}>
              Get started
            </Button>
          </Link>
        </div>
      </div>
    </nav>
  );
}

function MoreGuides({ current }: { current: Guide }) {
  const others = GUIDES.filter((g) => g.slug !== current.slug);
  return (
    <div className="mt-16 pt-8" style={{ borderTop: `1px solid ${SOL.base2}` }}>
      <div className="text-mark font-mono uppercase tracking-wider mb-4" style={{ color: SOL.base01 }}>
        More guides
      </div>
      <div className="grid sm:grid-cols-2 gap-3">
        {others.map((g) => <GuideCard key={g.slug} guide={g} />)}
      </div>
    </div>
  );
}

export default function GuidePage() {
  const params = useParams<{ slug: string }>();
  const guide = getGuide(params.slug ?? "");
  const slug = guide?.slug ?? "";
  const figure = useCallback((name: string) => guideFigure(slug, name), [slug]);

  usePageMeta(
    guide ? `${guide.title} — Codecast docs` : "Guide not found — Codecast docs",
    guide?.dek ?? "Guides to codecast's features.",
  );

  if (!guide) {
    return (
      <main className="min-h-screen w-full" style={{ backgroundColor: SOL.base3 }}>
        <GuideNav />
        <div className="max-w-2xl mx-auto px-6 py-24 text-center">
          <h1 className="text-2xl font-bold font-mono mb-3" style={{ color: SOL.base03 }}>No such guide</h1>
          <p className="mb-6" style={{ color: SOL.base00 }}>
            The guide you followed a link to does not exist (or moved).
          </p>
          <Link href="/documentation" className="underline" style={{ color: SOL.blue }}>
            Back to the documentation
          </Link>
        </div>
      </main>
    );
  }

  const content = getGuideContent(guide.slug) ?? "";

  return (
    <main className="min-h-screen w-full overflow-x-hidden" style={{ backgroundColor: SOL.base3 }}>
      <FigureStyles />
      <GuideNav />
      <article className="max-w-3xl mx-auto px-6 pt-14 pb-24">
        <Link href="/documentation" className="inline-flex items-center gap-1 text-sm font-medium mb-8" style={{ color: SOL.yellow }}>
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Documentation
        </Link>

        <header className="mb-10">
          <div className="text-mark font-mono uppercase tracking-wider mb-3" style={{ color: SOL.base01 }}>
            {guide.category}
          </div>
          <h1 className="text-4xl font-bold leading-[1.15] tracking-tight font-mono" style={{ color: SOL.base03 }}>
            {guide.title}
          </h1>
          <p className="mt-4 text-lg leading-relaxed" style={{ color: SOL.base00 }}>{guide.dek}</p>
          <div className="mt-5 flex items-center gap-3 font-mono text-sm" style={{ color: SOL.base1 }}>
            <time dateTime={guide.published}>{formatGuideDate(guide.published)}</time>
            <span aria-hidden>&middot;</span>
            <span>{readingMinutes(content)} min read</span>
          </div>
          {guide.feature && (
            <Link
              href={agentFeatureHref(guide.feature)}
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[13px] font-medium"
              style={{ backgroundColor: SOL.base2, color: SOL.base02 }}
            >
              Turn it on in Agent features <span aria-hidden style={{ color: SOL.yellow }}>&rarr;</span>
            </Link>
          )}
        </header>

        <SiteMarkdown source={content} look="guide" accent={SOL.blue} figure={figure} />

        <MoreGuides current={guide} />
      </article>
    </main>
  );
}
