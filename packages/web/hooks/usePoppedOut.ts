import { useLocation } from "react-router";
import { useHasAppWindowAt, useDesktopAppWindowAt } from "./useDesktopWindowRole";
import type { DesktopApp } from "../lib/desktopApps";

/** True while `app` (when given) lives in a window of its own and this is
 *  not that window: the rail's rows for it become doors. */
export function usePoppedOut(app: DesktopApp | undefined): boolean {
  return usePoppedOutAt(app, useLocation().pathname);
}

/** usePoppedOut for a caller that already holds the path (the rail). */
export function usePoppedOutAt(app: DesktopApp | undefined, pathname: string): boolean {
  const has = useHasAppWindowAt(app ?? "chat", pathname);
  const here = useDesktopAppWindowAt(pathname);
  return !!app && has && here !== app;
}
