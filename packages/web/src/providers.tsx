import { ConvexReactClient } from "convex/react";
import { recoveringWebSocket } from "@codecast/shared/network";
import { ReactNode, useRef } from "react";
import { toast } from "sonner";
import { captureException } from "@sentry/react";
import { useInboxStore, useTrackedStore } from "../store/inboxStore";
import { subscribeGestures } from "../store/gestureBridge";
import { applyBridgedGesture } from "../store/syncReplication";
import { ThemeProvider } from "@/components/ThemeProvider";
import { LocaleSync } from "@/components/LocaleSync";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { Toaster } from "@/components/ui/sonner";
import { DesktopProvider } from "@/components/DesktopProvider";
import { OpenInDesktopHandoff } from "@/components/OpenInDesktopHandoff";
import { ShortcutProvider, setKeyBindings, isMac } from "@/shortcuts";
import { shortcutCatalog } from "@/shortcuts/registry";
import { identifyTraits } from "@codecast/shared/analytics/identify";
import { desktopMenuKeys } from "@codecast/shared/contracts/keyBindings";
import { dispatchRefusalReason } from "@/lib/dispatchBinding";
import { bridge } from "@/lib/desktop";
import { TipProvider } from "@/tips/TipProvider";
import { useMountEffect } from "@/hooks/useMountEffect";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { identifyUser, keepReplay, resetUser } from "@/lib/analytics";
import { CodecastAuthRoot } from "@/lib/authRoot";
import { CONVEX_URL } from "@/lib/localAuth";
import { DOCS_SHOTS, docsShotsConvex } from "@/lib/docsShots/flag";
import { AgentTabOverride } from "@/lib/agentTabGuard";
import { bindCloseAdviceCall, type AdviseAfterClose } from "@/lib/closeAdviceBar";
import { api } from "@codecast/convex/convex/_generated/api";

import { useWatchEffect } from "../hooks/useWatchEffect";
// The person's own key bindings (client_state.ui.key_bindings) into the live
// shortcut catalog. Rebinding in settings, on another device, or by an agent
// through `cast shortcuts` all land in the store, and from there here.
function KeyBindingsSync() {
  const s = useTrackedStore([(s) => s.clientState.ui?.key_bindings]);
  const bindings = s.clientState.ui?.key_bindings;
  useWatchEffect(() => {
    setKeyBindings(bindings);
    // The desktop menu bar repeats a few chords natively; it follows too.
    bridge("setMenuKeys")?.(desktopMenuKeys(bindings, shortcutCatalog.shortcuts, isMac));
  }, [bindings]);
  return null;
}

// Cross-window gesture bridge receiver. Mounted here (not in DashboardLayout)
// because EVERY same-origin window shares the one IndexedDB principal store and
// can therefore clobber a sibling's gesture with a stale whole-row put — the
// compose palette has its own store and no dashboard shell. Rebinding on the
// signed-in user keeps two accounts on separate channels; the effect's cleanup
// closes the old channel, so a switched-away account stops listening.
function GestureBridge() {
  useMountEffect(() => {
    const currentUserId = () => useInboxStore.getState().currentUser?._id?.toString?.() ?? null;
    const bind = () => subscribeGestures(currentUserId(), currentUserId, applyBridgedGesture);
    let boundTo = currentUserId();
    let stop = bind();
    const unsubscribe = useInboxStore.subscribe(() => {
      const next = currentUserId();
      if (next === boundTo) return;
      boundTo = next;
      stop();
      stop = bind();
    });
    return () => {
      unsubscribe();
      stop();
    };
  });
  return null;
}

// "Set session model didn't go through — not authorized". The command name
// rides convCommand's args; the reason is the last server refusal in the
// (possibly nested) error message, minus stack-frame and client-suffix noise.
function describeDispatchFailure(f: { action: string; args: unknown; message: string }): string {
  const command = f.action === "convCommand" && Array.isArray(f.args) ? String(f.args[1]) : f.action;
  const label = command
    .replace(/([A-Z])/g, " $1")
    .toLowerCase()
    .trim()
    .replace(/^./, (c) => c.toUpperCase());
  const friendly = dispatchRefusalReason(f.message);
  return `${label} didn't go through — ${friendly}`;
}

// Turns a permanent dispatch rejection (recorded by useEnsureDispatch) into a
// visible toast. Lives here rather than in the shared hook because sonner is
// DOM-only and the hook is also bundled by the mobile app.
function DispatchFailureToast() {
  const failure = useInboxStore((s) => s.lastDispatchFailure);
  const lastShownAt = useRef(0);
  useWatchEffect(() => {
    if (!failure || failure.at === lastShownAt.current) return;
    lastShownAt.current = failure.at;
    const text = describeDispatchFailure(failure);
    toast.error(text);
    // The server's reason reaches no log it can be read back from later, so
    // record it. The action name only: args can carry what the person typed.
    captureException(new Error(text), { tags: { source: "dispatch-failure", dispatch_action: failure.action } });
  }, [failure]);
  return null;
}

const NEW_USER_REPLAY_MS = 7 * 24 * 3600_000;

function AnalyticsIdentify() {
  const { user } = useCurrentUser();
  const lastId = useRef<string | null>(null);
  const id = user?._id ?? null;
  // Hiding the address later identifies again, so the vendors learn the trait set without it.
  const seen = id ? `${id}:${user!.hide_email ? "hidden" : "shown"}` : null;
  if (id && seen !== lastId.current) {
    lastId.current = seen;
    identifyUser(id, identifyTraits(user!));
    // A person's first week is where the product loses them: every one of those sessions is worth watching.
    const createdAt = user!._creationTime as number | undefined;
    if (typeof createdAt === "number" && Date.now() - createdAt < NEW_USER_REPLAY_MS) keepReplay("new_user");
  } else if (!id && lastId.current) {
    lastId.current = null;
    resetUser();
  }
  return null;
}

const convex: ConvexReactClient = DOCS_SHOTS
  ? docsShotsConvex()
  : import.meta.hot?.data?.convexClient ??
  new ConvexReactClient(CONVEX_URL, {
    unsavedChangesWarning: false,
    webSocketConstructor: recoveringWebSocket(),
  });

if (import.meta.hot) {
  import.meta.hot.data.convexClient = convex;
}

// Close advice on the undo bar (lib/closeAdviceBar): the one server call. In
// dev, `window.__closeAdviceOverride = (sessions) => ({ results })` answers in
// its place, since a dev server talks to prod where the action may not be yet.
const adviseAfterClose: AdviseAfterClose = (sessions, gesture) => {
  const override = import.meta.env.DEV && typeof window !== "undefined" ? (window as any).__closeAdviceOverride : undefined;
  if (typeof override === "function") return Promise.resolve(override(sessions, gesture));
  return convex.action(api.closeAdvice.adviseAfterClose, { sessions, gesture });
};
if (!DOCS_SHOTS) bindCloseAdviceCall(adviseAfterClose);

// Dev-only introspection, next to `window.__inboxStore`: the perf harness
// (scripts/perf/ws-bytes.mjs) names socket traffic by asking the client which
// query id maps to which function, instead of waiting for Add frames.
if (import.meta.env.DEV && typeof window !== "undefined") {
  (window as any).__convexClient = convex;
  // Fire any toast from the console to check its face: __toast.success("Saved").
  (window as any).__toast = toast;
}

export function Providers({ children }: { children: ReactNode }) {
  return (
    <CodecastAuthRoot client={convex}>
      <ThemeProvider>
        <ShortcutProvider>
        <TipProvider>
        {/* Docs shots capture what a person sees from an agent's tab, on an
            origin holding only the fixture world; elsewhere no override. */}
        <AgentTabOverride.Provider value={DOCS_SHOTS ? false : undefined}>
        {children}
        </AgentTabOverride.Provider>
        <ErrorBoundary name="DesktopProvider" level="inline">
          <DesktopProvider />
        </ErrorBoundary>
        <ErrorBoundary name="OpenInDesktopHandoff" level="inline">
          <OpenInDesktopHandoff />
        </ErrorBoundary>
        <KeyBindingsSync />
        <LocaleSync />
        <GestureBridge />
        <AnalyticsIdentify />
        <DispatchFailureToast />
        <Toaster position="bottom-right" />
        </TipProvider>
        </ShortcutProvider>
      </ThemeProvider>
    </CodecastAuthRoot>
  );
}
