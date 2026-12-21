// Report the session this screen shows to the person's own view log (convex
// sessionViews.reportView), while the screen is focused in the navigator and
// the app is in the foreground: the same two conditions as useAckActiveSession.
// The log never reaches desktop presence or teammates.
import { useCallback, useEffect, useState } from "react";
import { AppState, Platform } from "react-native";
import { useFocusEffect } from "expo-router";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { isConvexId, useInboxStore } from "@codecast/web/store/inboxStore";
import { createReportTracker, createSessionViewReporter } from "@/lib/sessionViewReporter";
import { msSinceTouch } from "@/lib/lastTouch";

// One client for this app process: the server keeps one open row per client.
// Made on first use, after the crypto polyfill (lib/polyfills) is in.
let clientId: string | null = null;
/** This app process's id in the view log, for a read that must tell its own
 *  open row from another device's (sessionViews.previousVisitOf). */
export function sessionViewClientId(): string {
  return (clientId ??= (globalThis as any).crypto.randomUUID() as string);
}
const reports = createReportTracker(3_000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
/** Resolves once this client's view reports sent so far have landed (or after
 *  a few seconds): a read after a return waits for it, so the visit that just
 *  ended is closed in the log when it is read. */
export function sessionViewReportsSettled(): Promise<void> {
  return reports.settled();
}
let sendReport: ((args: { client_id: string; surface: string; viewing_conversation_id?: Id<"conversations">; hidden?: boolean; idle_ms?: number; ended_at?: number }) => Promise<unknown>) | null = null;
const reporter = createSessionViewReporter({
  send: ({ viewing, hidden, idleMs, at }) => {
    const sent = sendReport?.({
      client_id: sessionViewClientId(),
      surface: Platform.OS,
      ...(viewing ? { viewing_conversation_id: viewing as Id<"conversations">, idle_ms: idleMs } : { ended_at: at }),
      ...(hidden ? { hidden } : {}),
    });
    if (sent) reports.track(sent).catch(() => {});
  },
  now: Date.now,
  idleMs: () => msSinceTouch(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});

export function useReportSessionView(sessionKey: string | null): void {
  const report = useMutation(api.sessionViews.reportView);
  sendReport = report;
  const [screen] = useState(() => ({}));
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(() => AppState.currentState === "active");
  // The screen is keyed by a store key, which may be an optimistic stub until
  // the server row lands: only a real conversation id is reported.
  const conversationId = useInboxStore((s) => {
    if (!sessionKey) return null;
    const id = s.sessions[sessionKey]?._id ?? sessionKey;
    return isConvexId(id) ? id : null;
  });

  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => setActive(state === "active"));
    return () => sub.remove();
  }, []);

  useEffect(() => {
    if (focused && active && conversationId) reporter.show(screen, conversationId);
    else reporter.hide(screen, !active);
  }, [screen, focused, active, conversationId]);

  // Closing the screen closes its view.
  useEffect(() => () => reporter.hide(screen), [screen]);
}
