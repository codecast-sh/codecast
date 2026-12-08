"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback } from "react";
import { Button } from "@/components/ui/button";
import { BlogNav, SOL } from "./blogChrome";
import { FigureStyles } from "./figureKit";
import { postFigure } from "./figures";
import { getPost, postDateLabel } from "./posts";
import { getPostContent } from "./postContent";
import { useRouteMeta } from "../pageMeta";
import { SiteMarkdown } from "../content/SiteMarkdown";
import { splitNotes } from "../content/markdownText";

const GITHUB = { href: "https://github.com/codecast-sh", label: "View on GitHub" };

/** Every blog post: its entry in posts.ts, its body from content/<slug>.md. */
export default function PostPage() {
  const params = useParams<{ slug: string }>();
  const slug = params.slug ?? "";
  const post = getPost(slug);
  const source = post ? getPostContent(post.slug) : undefined;
  useRouteMeta(`/blog/${slug}`);
  const figure = useCallback((name: string) => postFigure(slug, name), [slug]);

  if (!post || source === undefined) {
    return (
      <main className="min-h-screen w-full" style={{ backgroundColor: SOL.base3 }}>
        <BlogNav />
        <div className="max-w-2xl mx-auto px-6 py-24 text-center">
          <h1 className="text-2xl font-bold font-mono mb-3" style={{ color: SOL.base03 }}>No such post</h1>
          <Link href="/blog" className="underline" style={{ color: SOL.blue }}>Back to the blog</Link>
        </div>
      </main>
    );
  }

  const { body, notes } = splitNotes(source);
  const next = post.next ?? GITHUB;
  const nextExternal = !next.href.startsWith("/");
  const nextButton = (
    <Button size="lg" variant="outline" className="bg-transparent text-base px-8 h-12 font-medium" style={{ borderColor: SOL.base1, color: SOL.base01 }}>
      {next.label}
    </Button>
  );

  return (
    <main className="min-h-screen w-full overflow-x-hidden" style={{ backgroundColor: SOL.base3 }}>
      <FigureStyles />
      <BlogNav />

      <article className="max-w-2xl mx-auto px-6 pt-16 pb-24">
        <Link href="/blog" className="inline-flex items-center gap-1 text-sm font-medium mb-8" style={{ color: SOL.yellow }}>
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
          </svg>
          Blog
        </Link>

        <header className="mb-10">
          <h1 className="text-4xl md:text-5xl font-bold leading-[1.12] tracking-tight font-mono" style={{ color: SOL.base03 }}>
            {post.title}
          </h1>
          <p className="mt-5 text-xl leading-relaxed" style={{ color: SOL.base00 }}>{post.dek}</p>
          <div className="mt-6 flex items-center gap-3 font-mono text-sm" style={{ color: SOL.base1 }}>
            <span>{post.author}</span>
            <span aria-hidden>&middot;</span>
            <time dateTime={post.date}>{postDateLabel(post)}</time>
            <span aria-hidden>&middot;</span>
            <span>{post.readingMinutes} min read</span>
          </div>
        </header>

        <SiteMarkdown source={body} look="article" quote="pull" figure={figure} />

        <div className="mt-10 flex flex-col sm:flex-row gap-4">
          <Link href="/signup">
            <Button size="lg" className="text-white text-base px-8 h-12 font-medium" style={{ backgroundColor: SOL.base03 }}>
              Start free
            </Button>
          </Link>
          {nextExternal ? (
            <a href={next.href} target="_blank" rel="noopener noreferrer">{nextButton}</a>
          ) : (
            <Link href={next.href}>{nextButton}</Link>
          )}
        </div>

        {notes && (
          <div className="mt-10">
            <SiteMarkdown source={notes} look="article" small />
          </div>
        )}
      </article>
    </main>
  );
}
