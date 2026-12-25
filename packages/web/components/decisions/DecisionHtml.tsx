import { createPortal } from "react-dom";
import { createContext, useContext, useState, type ReactNode } from "react";
import { usePageInfo } from "../../hooks/usePageInfo";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { pageMetaUrl } from "../../lib/publishedPageUrls";
import { sanitizeCanvasHtml } from "../../lib/canvasSanitize";
import { ShadowCanvas } from "../HtmlSnippet";

const AnswerTarget = createContext<{ target: HTMLElement | null; setTarget: (node: HTMLElement | null) => void } | null>(null);

export function DecisionHtmlLayout({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  return <AnswerTarget.Provider value={{ target, setTarget }}>{children}</AnswerTarget.Provider>;
}

export function DecisionHtmlAnswers({ children }: { children: ReactNode }) {
  const layout = useContext(AnswerTarget);
  return layout?.target ? createPortal(children, layout.target) : <>{children}</>;
}

/** Adapt a complete published document to the card's native shadow tree. */
export function decisionHtmlFragment(source: string): string {
  const doc = new DOMParser().parseFromString(source, "text/html");
  const styles = Array.from(doc.querySelectorAll("style"), (style) => {
    const css = style.textContent ?? "";
    style.remove();
    return `<style>${css.replace(/([^{}]+)\{/g, (_, selector: string) => `${selector.replace(/:root\b|\bhtml\b/g, ":host").replace(/\bbody\b/g, ".decision-html-body")}{`)}</style>`;
  }).join("");
  doc.body.classList.add("decision-html-body");
  const body = doc.body.outerHTML.replace(/^<body/, "<div").replace(/<\/body>$/, "</div>");
  const inherited = [...new Set(styles.match(/--sol-[\w-]+|--font-mono/g) ?? [])].map(name => `${name}:inherit`).join(";");
  const clean = new DOMParser().parseFromString(sanitizeCanvasHtml(`${styles}<style>:host{${inherited}}</style>${body}`, true), "text/html");
  const slot = clean.createElement("slot");
  slot.name = "decision-answers";
  const position = clean.querySelector("[data-decision-answers], dk-answers");
  if (position) position.replaceChildren(slot);
  else clean.body.append(slot);
  return clean.head.innerHTML + clean.body.innerHTML;
}

/** The report is the card's content, in the same scroll and theme as its answers.
 * Authors place data-decision-answers where the live controls belong. Existing
 * decision-kit dk-answers blocks receive the controls in place of static choices;
 * older reports without either receive them at the end. */
export function DecisionHtml({ slug, decision, fallback }: { slug: string; decision?: string | null; fallback?: ReactNode }) {
  const layout = useContext(AnswerTarget);
  const { info, keys } = usePageInfo(slug, decision);
  const [result, setResult] = useState<{ key: string; html?: string; failed?: boolean }>();
  const key = `${slug}:${info?.version ?? 0}:${keys}`;
  useWatchEffect(() => {
    if (!info || info.locked || info.missing) return;
    const controller = new AbortController();
    const url = pageMetaUrl(slug).replace("?meta=1", `?preview=1&r=v${info.version ?? 0}${keys}`);
    void fetch(url, { signal: controller.signal, referrerPolicy: "no-referrer" }).then(async (response) => {
      if (!response.ok || !response.headers.get("X-Cast-Version")) throw new Error("Report unavailable");
      const html = decisionHtmlFragment(await response.text());
      if (!controller.signal.aborted) setResult({ key, html });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ key, failed: true });
    });
    return () => controller.abort();
  }, [key, info?.locked, info?.missing, !!info]);
  if (result?.key === key && result.html) return <div data-decision-html><ShadowCanvas html={result.html}>{layout && <div slot="decision-answers" ref={layout.setTarget} className="mt-6" style={{ gridColumn: "1 / -1" }} />}</ShadowCanvas></div>;
  return <div data-decision-html-fallback aria-busy={!info?.locked && !info?.missing && !(result?.key === key && result.failed)}>{fallback}</div>;
}
