"use client";

import type { ReactNode } from "react";
import { MarketingNav } from "@/components/marketing/MarketingNav";

/**
 * Shared chrome for the /blog surface — kept inside the blog route folder so the
 * blog owns its own layout without touching any other marketing page. Colors are
 * the Solarized-light palette used verbatim across the rest of the marketing site
 * (see (marketing)/page.tsx, /about, /changelog); headings are mono, same as the
 * landing page.
 */

export const SOL = {
  base03: "#002b36",
  base02: "#073642",
  base01: "#586e75",
  base00: "#657b83",
  base0: "#839496",
  base1: "#93a1a1",
  base2: "#eee8d5",
  base3: "#fdf6e3",
  yellow: "#b58900",
  orange: "#cb4b16",
  red: "#dc322f",
  magenta: "#d33682",
  violet: "#6c71c4",
  blue: "#268bd2",
  cyan: "#2aa198",
  green: "#859900",
} as const;

/**
 * Nav for the blog and support surfaces: the shared marketing bar at the
 * blog's narrower width. `active` is the path of the page rendering it.
 */
export function BlogNav({ active = "/blog" }: { active?: string }) {
  return <MarketingNav active={active} containerClassName="max-w-5xl" />;
}

/**
 * Terminal card matching the landing page's terminal styling (traffic-light dots,
 * dark Solarized body). `children` is rendered inside a horizontally scrollable
 * <pre> so captured CLI output never forces the page to scroll sideways on mobile.
 * Pass `wrap` for prose-heavy captures (transcript excerpts) whose long lines
 * should flow rather than scroll; leave it off for column-aligned output.
 */
export function Terminal({ label, wrap = false, children }: { label: string; wrap?: boolean; children: ReactNode }) {
  return (
    <div className="rounded-xl border shadow-xl overflow-hidden my-6" style={{ backgroundColor: SOL.base03, borderColor: "#094959" }}>
      <div className="flex items-center gap-2 px-4 py-2.5" style={{ backgroundColor: SOL.base02, borderBottom: "1px solid #094959" }}>
        <div className="flex gap-1.5">
          <div className="w-3 h-3 rounded-full" style={{ backgroundColor: SOL.red }} />
          <div className="w-3 h-3 rounded-full" style={{ backgroundColor: SOL.yellow }} />
          <div className="w-3 h-3 rounded-full" style={{ backgroundColor: SOL.green }} />
        </div>
        <span className="text-xs font-mono ml-2" style={{ color: SOL.base01 }}>{label}</span>
      </div>
      <div className="overflow-x-auto">
        <pre className={`p-4 font-mono text-[12px] leading-relaxed${wrap ? " whitespace-pre-wrap break-words" : ""}`} style={{ color: SOL.base0 }}>{children}</pre>
      </div>
    </div>
  );
}

/** A shell prompt line: green `$` then the muted command text. */
export function Cmd({ children }: { children: ReactNode }) {
  return (
    <span>
      <span style={{ color: SOL.green }}>$</span>
      <span style={{ color: SOL.base1 }}> {children}</span>
      {"\n"}
    </span>
  );
}

/** Section heading inside a post body. */
export function H2({ children }: { children: ReactNode }) {
  return (
    <h2 className="text-2xl font-bold font-mono tracking-tight mt-12 mb-4" style={{ color: SOL.base03 }}>
      {children}
    </h2>
  );
}

/** Body paragraph inside a post. */
export function P({ children }: { children: ReactNode }) {
  return <p className="text-[17px] leading-8 mb-5" style={{ color: SOL.base01 }}>{children}</p>;
}

/** Inline code inside post prose. */
export function Code({ children }: { children: ReactNode }) {
  return (
    <code className="font-mono text-[14px] px-1.5 py-0.5 rounded" style={{ backgroundColor: SOL.base2, color: SOL.base02 }}>
      {children}
    </code>
  );
}

/** A figure with a mono caption: the content sits on a bordered card, or on
 *  the page itself when it brings its own frame (`bare`). `wide` lets it
 *  break out of the text column on desktop, for illustrations that need the room. */
export function Figure({ caption, wide = false, bare = false, children }: { caption: ReactNode; wide?: boolean; bare?: boolean; children: ReactNode }) {
  return (
    <figure className={`my-8${wide ? " md:-mx-20" : ""}`}>
      {bare ? children : (
        <div className="rounded-xl border shadow-xl overflow-hidden" style={{ borderColor: SOL.base2, backgroundColor: SOL.base3 }}>
          {children}
        </div>
      )}
      {caption && (
        <figcaption className="mt-3 text-sm font-mono text-center" style={{ color: SOL.base1 }}>
          {caption}
        </figcaption>
      )}
    </figure>
  );
}

/** Images under /docs/ are written by scripts/docs-shots.ts through
 *  docs-shots/frame.html, so they arrive framed (plate, window, shadow) and
 *  must not be boxed a second time. */
export function isFramedShot(src: string): boolean {
  return src.startsWith("/docs/");
}

/** A screenshot with a mono caption. A framed shot (isFramedShot) shows as it
 *  is; a raw capture sits on the bordered card. */
export function Screenshot({ src, alt, caption, wide = false, eager = false }: { src: string; alt: string; caption: ReactNode; wide?: boolean; eager?: boolean }) {
  return (
    <Figure caption={caption} wide={wide} bare={isFramedShot(src)}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} className="w-full h-auto block" loading={eager ? "eager" : "lazy"} />
    </Figure>
  );
}

/** Small captures shown at a fixed display width (the PNGs are 2x), centred on a
 *  tinted ground. Several images sit side by side and wrap on narrow screens. */
export function CardShots({ images, width, caption }: { images: Array<{ src: string; alt: string }>; width: number; caption: ReactNode }) {
  return (
    <Figure caption={caption}>
      <div className="flex flex-wrap justify-center gap-6 px-4 py-6" style={{ backgroundColor: SOL.base2 }}>
        {images.map((image) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={image.src} src={image.src} alt={image.alt} loading="lazy" className="block max-w-full h-auto" style={{ width }} />
        ))}
      </div>
    </Figure>
  );
}

/** One small capture; see CardShots. */
export function CardShot({ src, alt, width, caption }: { src: string; alt: string; width: number; caption: ReactNode }) {
  return <CardShots images={[{ src, alt }]} width={width} caption={caption} />;
}

/** A prompt as it was typed to an agent, quoted in mono. */
export function Prompt({ children }: { children: ReactNode }) {
  return (
    <blockquote className="my-6 border-l-2 pl-5 font-mono text-[15px] leading-relaxed" style={{ borderColor: SOL.base1, color: SOL.base01 }}>
      {children}
    </blockquote>
  );
}
