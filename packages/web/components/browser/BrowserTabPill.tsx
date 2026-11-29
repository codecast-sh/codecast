"use client";

// The "open tab" affordance on a `cast browser` row, and the same actions
// for the live watch pane: raise the driven tab in the human's Chrome, and
// when it is gone, offer to bring the page back.
//
// The pill talks to the daemon on this machine (lib/browserFocus.ts) and
// reports what it heard — a click that does nothing is the failure mode
// this exists to end. Everything that used to be a silent no-op is now a
// state on the pill: focusing, a reopen offer for a closed tab, a note for
// a daemon that is not here or not answering. A `cast browser` tab is only
// ever RAISED, never copied: the pill does not open the URL in the viewer's
// own browser (modified clicks keep their native open-the-URL behaviour).

import { useContext, useId } from "react";
import { useConvex } from "convex/react";
import { ContextMenu, useContextMenu } from "../ui/context-menu";
import { Copy } from "lucide-react";
import { browserPaneMenuItems, copyAddress } from "../../lib/browserPaneMenuItems";
import { prefetchBrowserFocusEndpoint } from "../../lib/browserFocus";
import { OpenAddressForm } from "./OpenAddressForm";
import type { BrowserTabRef } from "../castCommand";
import { BrowserSessionContext, BROWSER_ROW_PILL, useBrowserTabActions, type BrowserTabActionState } from "../../hooks/useBrowserTabActions";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMountEffect } from "../../hooks/useMountEffect";

const OPEN_TAB_ICON = (
  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
  </svg>
);

/** The offer / busy / note rendering shared by the row pill and the watch pane. */
export function BrowserTabActionLabel({ state, idle }: { state: BrowserTabActionState; idle: React.ReactNode }) {
  switch (state.kind) {
    case "busy":
      return <span className="animate-pulse motion-reduce:animate-none">{state.verb}…</span>;
    case "offer":
      return <span>{state.needsUrl ? "tab is gone" : "reopen tab"}</span>;
    case "note":
      return <span>{state.text}</span>;
    default:
      return <>{idle}</>;
  }
}

function toneClass(state: BrowserTabActionState): string {
  switch (state.kind) {
    case "note":
      return "text-sol-red/80 border-sol-red/30 hover:text-sol-red";
    case "busy":
      return "text-sol-cyan border-sol-cyan/40";
    default:
      return "";
  }
}

/**
 * "open tab" for the driven browser tab behind a tool call (browserTabOf). A
 * Claude-in-Chrome tab opens through its clau.de link. A `cast browser` tab
 * is raised in the driven Chrome; when the daemon reports it gone, the pill
 * becomes the reopen offer, in the same quiet style. Discovery of the
 * daemon's loopback endpoint starts as soon as the pill renders, so by the
 * time the human clicks the endpoint is cached.
 */
export function BrowserTabPill({ tab }: { tab: BrowserTabRef }) {
  const convex = useConvex();
  const session = useContext(BrowserSessionContext);
  const castTab = tab.kind === "cast" ? tab : null;
  const isCast = !!castTab;
  const actions = useBrowserTabActions({ tabId: castTab?.tabId ?? null, url: castTab?.url ?? null, gone: castTab?.gone }, session);
  const menu = useContextMenu<string>();
  const formId = useId();
  useWatchEffect(() => {
    if (isCast) prefetchBrowserFocusEndpoint(convex);
  }, [isCast, convex]);

  if (tab.kind === "extension") {
    return (
      <a
        href={`https://clau.de/chrome/tab/${tab.tabId}`}
        target="_blank"
        rel="noopener noreferrer"
        className={BROWSER_ROW_PILL}
        onClick={(e) => e.stopPropagation()}
        title={`View tab ${tab.tabId}`}
      >
        {OPEN_TAB_ICON}
        <span>open tab</span>
      </a>
    );
  }

  const { state } = actions;
  const askAddress = state.kind === "offer" && !!state.needsUrl;
  const title =
    askAddress
      ? "The agent's tab is gone and no page address is known: type one to open it in the agent's browser, as this session."
      : state.kind === "offer"
      ? `${state.reason === "tab-gone" ? "The agent's tab is gone" : "The agent's browser is stopped"}. Reopen ${tab.url} in the cast browser, as this session, and raise it.`
      : state.kind === "note"
        ? state.text
        : `focus ${actions.tabId ? `tab ${actions.tabId}` : "the tab this agent is driving"} in the agent's browser${tab.url ? `\n${tab.url}` : ""}`;
  return (
    <span className="inline-flex items-center gap-0.5 flex-shrink-0">
      <a
        href={tab.url ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        className={`${BROWSER_ROW_PILL} ${toneClass(state)}`}
        onMouseEnter={actions.check}
        onClick={(e) => {
          e.stopPropagation();
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          // Without an address to bring back, the form beside the pill is the
          // way forward; focusing again would ask the same question.
          if (askAddress) document.getElementById(formId)?.querySelector("input")?.focus();
          else if (state.kind === "offer") actions.reopen();
          else actions.focus();
        }}
        title={title}
        aria-busy={state.kind === "busy"}
        onContextMenu={(e) => tab.url && menu.open(e, tab.url, { force: true })}
      >
        {(state.kind === "idle" || state.kind === "offer") && OPEN_TAB_ICON}
        <BrowserTabActionLabel state={state} idle={<span>open tab</span>} />
      </a>
      {(askAddress || (state.kind === "busy" && state.verb === "reopening" && !tab.url)) && (
        <span id={formId} className="inline-flex">
          <OpenAddressForm autoFocus busy={state.kind === "busy"} onOpen={(url) => actions.reopen(url)} />
        </span>
      )}
      {tab.url && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            copyAddress(tab.url!);
          }}
          className="inline-flex items-center px-0.5 py-0.5 rounded-full text-sol-text-dim hover:text-sol-cyan transition-colors"
          title={`Copy ${tab.url}`}
          aria-label="Copy page address"
        >
          <Copy className="w-2.5 h-2.5" />
        </button>
      )}
      {/* The page, in YOUR browser, as a pane. Deliberately not the same thing
          as raising the agent's tab or watching it live: this is a second
          visit to the same address with your own session, which is what you
          want when you are checking the agent's work rather than its steps. */}
      <ContextMenu state={menu}>
        {(url) => browserPaneMenuItems(url, { paneLabel: "Preview this page in a pane" })}
      </ContextMenu>
    </span>
  );
}
