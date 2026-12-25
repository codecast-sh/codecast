import { createPortal } from "react-dom";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { usePageInfo } from "../../hooks/usePageInfo";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { ANSWER_SLOT, decisionPageFragment, heldDecisionPage, loadDecisionPage, type DecisionPage } from "../../lib/decisionPage";
import { pagePreviewUrl } from "../../lib/publishedPageUrls";
import { ShadowCanvas } from "../HtmlSnippet";
import { PageNote, PreloadPublishedPage, PublishedPageEmbed } from "../PublishedPageEmbed";
import { useTheme } from "../ThemeProvider";

const AnswerTarget = createContext<{ target: HTMLElement | null; setTarget: (node: HTMLElement | null) => void } | null>(null);

export function DecisionHtmlLayout({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const value = useMemo(() => ({ target, setTarget }), [target]);
  return <AnswerTarget.Provider value={value}>{children}</AnswerTarget.Provider>;
}

export function DecisionHtmlAnswers({ children }: { children: ReactNode }) {
  const layout = useContext(AnswerTarget);
  return layout?.target ? createPortal(children, layout.target) : <>{children}</>;
}

/** The page's markup, once it is here: undefined until then, null when the page has to be shown in its frame. */
function useDecisionPage(slug: string, decision?: string | null) {
  const { info, keys, error } = usePageInfo(slug, decision);
  const { theme } = useTheme();
  const url = info && !info.locked && !info.missing ? pagePreviewUrl(slug, info.version ?? 0, keys) : null;
  const [loaded, setLoaded] = useState<{ url: string; page?: DecisionPage }>();
  useWatchEffect(() => {
    if (!url) return;
    let current = true;
    loadDecisionPage(url).then(
      (page) => { if (current) setLoaded({ url, page }); },
      () => { if (current) setLoaded({ url }); },
    );
    return () => { current = false; };
  }, [url]);
  const page = heldDecisionPage(url) ?? (loaded?.url === url ? loaded?.page : undefined);
  const html = useMemo(() => page && decisionPageFragment(page, theme), [page, theme]);
  const unavailable = info?.locked ? "locked" as const : info?.missing ? "missing" as const : (url ? !page && loaded?.url === url : !info && error) ? "failed" as const : undefined;
  return { html, page, unavailable };
}

/** The report is the card's content, in the same scroll and theme as its answers.
 * Authors place data-decision-answers where the live controls belong. Existing
 * decision-kit dk-answers blocks receive the controls in place of static choices;
 * older reports without either receive them at the end.
 *
 * `words` is what the asker wrote on the decision itself. A page is written to
 * be read without them, so beside it they wait behind one press; without a page
 * they are all there is, and read whole. */
export function DecisionHtml({ slug, decision, words }: { slug: string; decision?: string | null; words?: ReactNode }) {
  const layout = useContext(AnswerTarget);
  const { html, page, unavailable } = useDecisionPage(slug, decision);
  if (html) return (
    <div data-decision-html>
      <ShadowCanvas html={html} onDraw={(root) => page?.kit.draw(root, window.location.origin)}>
        <div slot={ANSWER_SLOT} style={{ gridColumn: "1 / -1" }}>
          <AskersWords words={words} />
          {layout && <div ref={layout.setTarget} className="mt-6" />}
        </div>
      </ShadowCanvas>
    </div>
  );
  if (html === null) return (
    <div data-decision-html-frame>
      <PublishedPageEmbed slug={slug} decision={decision} whole />
      <AskersWords words={words} />
    </div>
  );
  return (
    <div data-decision-html-fallback aria-busy={!unavailable}>
      {words}
      {unavailable && <PageNote slug={slug} state={unavailable} />}
    </div>
  );
}

function AskersWords({ words }: { words?: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!words) return null;
  return (
    <details className="mt-6 text-[12px]" data-decision-words onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-sol-text-dim hover:text-sol-text w-fit">The asker's summary</summary>
      {open && <div className="mt-2">{words}</div>}
    </details>
  );
}

/** Has a report the reader is likely to open next ready to paint, however it will be shown. Renders nothing. */
export function PreloadDecisionPage({ slug, decision }: { slug: string; decision?: string | null }) {
  return useDecisionPage(slug, decision).html === null ? <PreloadPublishedPage slug={slug} decision={decision} /> : null;
}
