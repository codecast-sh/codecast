import { useMemo } from "react";
import {
  useNavigate,
  useLocation,
  useSearchParams as useRRSearchParams,
  useParams as useRRParams,
} from "react-router";
import { useTabContext } from "@/lib/tabParams";
import { useInboxStore } from "@/store/inboxStore";
import { borrowsTabShell } from "@/lib/desktop";
import { interceptSettingsNav, shouldUseTabRouting, tabNavigate } from "./tabRouting";
import { divertNavigation } from "@/lib/openIntent";
import { openInPinnedStage } from "@/lib/stage";

/**
 * Returns the current pathname. When tabs are active, reads from the active
 * tab's path so the sidebar and other components outside TabParamsCtx
 * reflect the tab's current route.
 */
export function usePathname(): string {
  const tabCtx = useTabContext();
  const shellPath = useShellPathname();
  return tabCtx ? tabCtx.pathname : shellPath;
}

/**
 * The shell's pathname: the active tab's path (a split stage's focused pane),
 * which the sidebar reads, whatever pane the caller is mounted in. A pane's
 * own usePathname answers with that pane's route instead.
 */
export function useShellPathname(): string {
  const tabPath = useInboxStore(tabShellPathOf);
  const routerPath = useLocation().pathname;

  // A detached tab window or a browser pane's page hydrates the SHARED tabs
  // but renders no tab shell — the active tab there belongs to another window
  // and says nothing about what this document shows. Its truth is the real URL.
  if (tabPath && !borrowsTabShell()) return tabPath;
  return routerPath;
}

type ShellState = ReturnType<typeof useInboxStore.getState>;

function tabShellPathOf(s: ShellState): string | null {
  if (s.tabs.length > 0 && s.activeTabId) {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    return tab?.path?.split("?")[0].split("#")[0] ?? null;
  }
  return null;
}

/**
 * useShellPathname as a store selector, for a page to hand its many rows: each
 * row reads the path inside its own store selector and re-renders only when
 * what it derives changes. The selector itself stays the same while the shell
 * is the tab shell, so focusing another pane of a split (which moves the path
 * and the address) changes nothing the page passes down.
 */
export function useShellPathSelector(): (s: ShellState) => string | null {
  const tabShell = useInboxStore((s) => tabShellPathOf(s) != null) && !borrowsTabShell();
  const routerPath = useLocation().pathname;
  const fromRouter = tabShell ? null : routerPath;
  return useMemo(() => (fromRouter == null ? tabShellPathOf : () => fromRouter), [fromRouter]);
}

export function useRouter() {
  const navigate = useNavigate();
  // The tab this component renders in, so a background (prewarm) pane's
  // navigations move its OWN tab instead of the one the user is looking at.
  const tabCtx = useTabContext();
  const tabId = tabCtx?.tabId;
  // A pane-hosted page (lib/tabParams `navigate`) routes within its pane.
  const paneNavigate = tabCtx?.navigate;
  return useMemo(
    () => ({
      // The second arg mirrors Next.js's `NavigateOptions` (e.g. `{ scroll }`).
      // We don't act on it, but accepting it keeps `router.push/replace(path,
      // { scroll: false })` call sites type-checking against this shim.
      // `state` is the history entry's own state (location.state), for a
      // screen that tells an in-screen open from an arrival by URL.
      push: (path: string, options?: { scroll?: boolean; state?: unknown }) => {
        // A Cmd-click's push opens the path in a background tab / detached
        // window instead (lib/openIntent) — the current view stays put.
        if (divertNavigation(path)) return;
        if (paneNavigate) { paneNavigate(path, "push"); return; }
        const settings = interceptSettingsNav(path);
        if (settings) {
          if (settings.carryUrl) navigate(settings.carryUrl, { replace: true });
          return;
        }
        if (shouldUseTabRouting(path)) {
          // An open from outside a pane (the palette) follows a pin as a link does.
          if (openInPinnedStage(path)) return;
          tabNavigate(path, "push", tabId, options?.state);
        } else {
          navigate(path, { state: options?.state });
        }
      },
      replace: (path: string, options?: { scroll?: boolean; state?: unknown }) => {
        // A replace canonicalizes the current URL; it never claims a Cmd-click
        // on its own, but stands down when a sibling push in the same click did.
        if (divertNavigation(path, { openable: false })) return;
        if (paneNavigate) { paneNavigate(path, "replace"); return; }
        const settings = interceptSettingsNav(path);
        if (settings) {
          if (settings.carryUrl) navigate(settings.carryUrl, { replace: true });
          return;
        }
        if (shouldUseTabRouting(path)) {
          tabNavigate(path, "replace", tabId, options?.state);
        } else {
          navigate(path, { replace: true, state: options?.state });
        }
      },
      back: () => navigate(-1),
      forward: () => navigate(1),
      refresh: () => window.location.reload(),
      prefetch: (_path: string) => {},
    }),
    [navigate, tabId, paneNavigate],
  );
}

export function useSearchParams(): URLSearchParams {
  const tabCtx = useTabContext();
  const [rrSearchParams] = useRRSearchParams();
  return tabCtx ? tabCtx.searchParams : rrSearchParams;
}

export function useParams<T extends Record<string, string> = Record<string, string>>(): T {
  const tabCtx = useTabContext();
  const rrParams = useRRParams();
  return (tabCtx ? tabCtx.params : rrParams) as T;
}

export function redirect(path: string): never {
  window.location.href = path;
  throw new Error("redirect");
}

export function notFound(): never {
  throw new Response("Not Found", { status: 404 });
}
