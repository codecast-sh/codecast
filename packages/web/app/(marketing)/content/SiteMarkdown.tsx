"use client";

import Link from "next/link";
import { Children, Suspense, isValidElement, useMemo, type AnchorHTMLAttributes, type ComponentType, type ReactNode } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { KeyCap } from "@/components/KeyCap";
import { headingId } from "./markdownText";
import { CardShots, Cmd, Code, Figure, H2, P, Prompt, SOL, Terminal, isFramedShot } from "../blog/blogChrome";

/**
 * The one markdown renderer for the public site: blog posts, field-manual
 * chapters and documentation guides all render through it.
 *
 * Beyond plain markdown it understands:
 *  - an image alone in a paragraph is a figure, its title the caption; two or
 *    more side by side are a pair. `#wide` or `#narrow` on the src overrides
 *    the look's default width.
 *  - ```figure [narrow] [bare]: first line names a component the page's
 *    `figure` resolver knows, the rest is the caption. A figure is wide on a
 *    framed card; `narrow` keeps it to the text column, `bare` drops the frame.
 *  - ```terminal [wrap] [label]: `$ ` lines are commands, the rest output.
 *  - ```prompt: a prompt as typed to an agent.
 *  - ```cards <width>: lines of `![alt](src)` shown small at that width, then
 *    the caption.
 *  - inline `kbd:<key>` is a keycap.
 */

export type Look = "article" | "guide";

export type FigureResolver = (name: string) => ComponentType | null;

type Props = {
  source: string;
  look: Look;
  /** Tints tables and asides; chapters pass their colour. */
  accent?: string;
  /** How a blockquote reads: a tinted aside (chapters, guides) or a pull quote (posts). */
  quote?: "aside" | "pull";
  figure?: FigureResolver;
  /** Small print under a post (its sources). */
  small?: boolean;
  /** Whether a lone image breaks out of the text column; defaults per look. */
  wideImages?: boolean;
};

function plainText(children: ReactNode): string {
  return Children.toArray(children)
    .map((c) => (typeof c === "string" ? c : isValidElement<{ children?: ReactNode }>(c) ? plainText(c.props.children) : ""))
    .join("");
}

function MdLink({ href, children }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const style = { color: SOL.blue };
  if (href?.startsWith("/")) {
    return <Link href={href} className="underline underline-offset-2" style={style}>{children}</Link>;
  }
  return <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2" style={style}>{children}</a>;
}

type MdNode = ExtraProps["node"];

/** A fenced block's language, meta words and body, when `node` is a <pre>. */
function fenceOf(node: MdNode): { lang: string; meta: string; body: string } | null {
  const code = node?.children[0];
  if (!code || code.type !== "element" || code.tagName !== "code") return null;
  const cls = code.properties?.className;
  const lang = (Array.isArray(cls) ? cls : []).map(String).find((c) => c.startsWith("language-"))?.slice(9) ?? "";
  const meta = String((code.data as { meta?: string } | undefined)?.meta ?? "");
  const text = code.children[0];
  return { lang, meta, body: text?.type === "text" ? text.value : "" };
}

/** A caption is plain text; its `code` spans still render as code. */
function Caption({ text }: { text?: string }) {
  return <>{(text ?? "").split(/`([^`]+)`/).map((part, i) => (i % 2 ? <Code key={i}>{part}</Code> : part))}</>;
}

type Img = { src: string; alt: string; title?: string; wide?: boolean };

function parseImg(props: { src?: unknown; alt?: string; title?: string }, defaultWide: boolean): Img {
  const raw = typeof props.src === "string" ? props.src : "";
  const [src, hash] = raw.split("#");
  const wide = hash === "wide" ? true : hash === "narrow" ? false : defaultWide;
  return { src, alt: props.alt ?? "", title: props.title, wide };
}

function ZoomImg({ src, alt }: { src: string; alt: string }) {
  return (
    <a href={src} target="_blank" rel="noopener noreferrer" className="block cursor-zoom-in">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} className="w-full h-auto block" loading="lazy" />
    </a>
  );
}

function Shot({ img }: { img: Img }) {
  return (
    <Figure caption={<Caption text={img.title ?? img.alt} />} wide={img.wide} bare={isFramedShot(img.src)}>
      <ZoomImg src={img.src} alt={img.alt} />
    </Figure>
  );
}

/** The images of a paragraph that holds nothing else, or null. */
function imagesOnly(node: MdNode): Array<{ src?: unknown; alt?: string; title?: string }> | null {
  const kids = (node?.children ?? []).filter((k) => !(k.type === "text" && !k.value.trim()));
  if (!kids.length || !kids.every((k) => k.type === "element" && k.tagName === "img")) return null;
  return kids.map((k) => {
    const p = k.type === "element" ? k.properties : {};
    return { src: p.src, alt: p.alt == null ? "" : String(p.alt), title: p.title == null ? undefined : String(p.title) };
  });
}

function TerminalFence({ meta, body }: { meta: string; body: string }) {
  const words = meta.trim().split(/\s+/).filter(Boolean);
  const wrap = words[0] === "wrap";
  const label = (wrap ? words.slice(1) : words).join(" ") || "terminal";
  const lines = body.replace(/\n$/, "").split("\n");
  return (
    <Terminal label={label} wrap={wrap}>
      {lines.map((line, i) => (line.startsWith("$ ") ? <Cmd key={i}>{line.slice(2)}</Cmd> : <span key={i}>{line}{"\n"}</span>))}
    </Terminal>
  );
}

const IMG_LINE = /^!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;

function CardsFence({ meta, body }: { meta: string; body: string }) {
  const width = Number(meta.trim()) || 320;
  const lines = body.trim().split("\n");
  const images = lines.flatMap((l) => {
    const m = IMG_LINE.exec(l.trim());
    return m ? [{ alt: m[1], src: m[2] }] : [];
  });
  const caption = lines.filter((l) => l.trim() && !IMG_LINE.test(l.trim())).join(" ");
  return <CardShots images={images} width={width} caption={<Caption text={caption} />} />;
}

function FigureFence({ meta, body, figure }: { meta: string; body: string; figure?: FigureResolver }) {
  const [name, ...rest] = body.trim().split("\n");
  const words = meta.trim().split(/\s+/);
  const caption = rest.join(" ").trim();
  const Comp = figure?.(name.trim());
  if (!Comp) return null;
  return (
    <Figure wide={!words.includes("narrow")} bare={words.includes("bare")} caption={caption && <Caption text={caption} />}>
      <Suspense fallback={<div className="h-64" />}>
        <Comp />
      </Suspense>
    </Figure>
  );
}

/** Type sizes and tones per look. Posts and chapters read as articles; guides are denser reference. */
const LOOKS = {
  article: {
    text: "text-[17px] leading-8",
    tone: SOL.base01,
    list: "mb-6 space-y-2",
    h3: "text-lg font-bold font-mono tracking-tight mt-9 mb-3",
    defaultWide: false,
  },
  guide: {
    text: "text-[15px] leading-7",
    tone: SOL.base00,
    list: "mb-4 space-y-1.5",
    h3: "text-lg font-semibold font-mono mt-8 mb-3",
    defaultWide: true,
  },
} as const;

function components({ look, accent = SOL.yellow, quote = "aside", figure, small, wideImages }: Omit<Props, "source">): Components {
  const L = LOOKS[look];
  const wideDefault = wideImages ?? L.defaultWide;
  const text = small ? "text-sm leading-relaxed" : L.text;
  const tone = small ? SOL.base1 : L.tone;
  return {
    h2: ({ children }) => {
      const id = headingId(plainText(children));
      if (look === "article") {
        return <div id={id} style={{ scrollMarginTop: "6rem" }}><H2>{children}</H2></div>;
      }
      return (
        <h2 id={id} className="text-2xl font-bold font-mono mt-12 mb-4 pt-6" style={{ color: SOL.base03, borderTop: `1px solid ${SOL.base2}`, scrollMarginTop: "6rem" }}>
          {children}
        </h2>
      );
    },
    h3: ({ children }) => (
      <h3 id={headingId(plainText(children))} className={L.h3} style={{ color: look === "article" ? SOL.base02 : SOL.base03 }}>{children}</h3>
    ),
    p: ({ node, children }) => {
      const imgs = imagesOnly(node);
      if (imgs) {
        const parsed = imgs.map((i) => parseImg(i, wideDefault));
        if (parsed.length === 1) return <Shot img={parsed[0]} />;
        return (
          <div className="grid md:grid-cols-2 gap-5 md:-mx-20">
            {parsed.map((img) => (
              <Figure key={img.src} caption={<Caption text={img.title ?? img.alt} />} bare={isFramedShot(img.src)}>
                <ZoomImg src={img.src} alt={img.alt} />
              </Figure>
            ))}
          </div>
        );
      }
      if (look === "article" && !small) return <P>{children}</P>;
      return <p className={`${text} mb-4`} style={{ color: tone }}>{children}</p>;
    },
    // Images inside running text; a lone image is handled by `p` above.
    img: (props) => <Shot img={parseImg(props, wideDefault)} />,
    a: MdLink,
    strong: ({ children }) => <strong className="font-semibold" style={{ color: SOL.base02 }}>{children}</strong>,
    ul: ({ children }) => <ul className={`list-disc pl-5 ${L.list} ${text}`} style={{ color: tone }}>{children}</ul>,
    ol: ({ children }) => <ol className={`list-decimal pl-5 ${L.list} ${text}`} style={{ color: tone }}>{children}</ol>,
    code: ({ className, children }) => {
      const raw = String(children ?? "");
      if (className?.includes("language-") || raw.includes("\n")) return <code className="font-mono">{children}</code>;
      if (raw.startsWith("kbd:")) return <KeyCap size="xs">{raw.slice(4)}</KeyCap>;
      return <Code>{children}</Code>;
    },
    pre: ({ node, children }) => {
      const fence = fenceOf(node);
      if (fence?.lang === "figure") return <FigureFence meta={fence.meta} body={fence.body} figure={figure} />;
      if (fence?.lang === "prompt") return <Prompt>{fence.body.trim()}</Prompt>;
      if (fence?.lang === "cards") return <CardsFence meta={fence.meta} body={fence.body} />;
      if (fence && (fence.lang === "terminal" || look === "article")) return <TerminalFence meta={fence.meta} body={fence.body} />;
      return (
        <pre className="rounded-lg p-4 my-5 text-[13px] leading-relaxed overflow-x-auto font-mono" style={{ backgroundColor: SOL.base03, color: SOL.base1, border: `1px solid ${SOL.base02}` }}>
          {children}
        </pre>
      );
    },
    blockquote: ({ children }) =>
      quote === "pull" ? (
        <blockquote className="my-8 border-l-2 pl-5 font-mono text-xl leading-relaxed" style={{ borderColor: accent, color: SOL.base03 }}>
          {/* The quote's paragraphs keep their words but not the body text's size and tone. */}
          {Children.map(children, (c) => (isValidElement<{ children?: ReactNode }>(c) ? <p>{c.props.children}</p> : c))}
        </blockquote>
      ) : (
        <aside
          className="my-8 rounded-xl px-6 pt-5 pb-1 [&_p]:text-[16px] [&_p]:leading-7"
          style={{ backgroundColor: `color-mix(in srgb, ${accent} 9%, ${SOL.base3})`, border: `1px solid color-mix(in srgb, ${accent} 30%, transparent)` }}
        >
          {children}
        </aside>
      ),
    table: ({ children }) => (
      <div className={`my-8 overflow-x-auto rounded-xl border${look === "article" ? " md:-mx-20" : ""}`} style={{ borderColor: SOL.base2 }}>
        <table className="w-full text-[14px] leading-6" style={{ borderCollapse: "collapse" }}>{children}</table>
      </div>
    ),
    th: ({ children }) => (
      <th
        className="text-left font-mono font-semibold px-4 py-3 text-[13px] align-bottom"
        style={{ color: SOL.base03, backgroundColor: `color-mix(in srgb, ${accent} 10%, ${SOL.base3})`, borderBottom: `2px solid ${accent}` }}
      >
        {children}
      </th>
    ),
    td: ({ children }) => <td className="px-4 py-3 align-top" style={{ color: SOL.base01, borderTop: `1px solid ${SOL.base2}` }}>{children}</td>,
  };
}

const REMARK = [remarkGfm];

export function SiteMarkdown({ source, look, accent, quote, figure, small, wideImages }: Props) {
  // A new map each render would remount every element it draws.
  const map = useMemo(() => components({ look, accent, quote, figure, small, wideImages }), [look, accent, quote, figure, small, wideImages]);
  return (
    <ReactMarkdown remarkPlugins={REMARK} components={map}>
      {source}
    </ReactMarkdown>
  );
}
