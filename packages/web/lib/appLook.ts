// How each app is drawn: a glyph and an accent (a tracker's own logo for the
// trackers, a lucide icon for the rest). Pure data with no hook
// or browser import, so the phone reads the same table (it draws the glyph
// natively, components/marks WebIcon) and no surface keeps a second copy.
import type { ComponentType, CSSProperties } from "react";
import { Bug, ChartLine, Mail, MessagesSquare, NotebookText, Plug } from "lucide-react";
import { trackerGlyph } from "./trackerGlyph";
import type { AppId } from "@codecast/shared/contracts";

/** Icons are drawn in their app's accent, so the type has to allow a style.
 *  Every value here takes both, a lucide icon or a tracker's logo. */
type AppIcon = ComponentType<{ className?: string; style?: CSSProperties }>;

/** Per-app render identity. Web-only on purpose — the shared descriptor stays
 *  free of render concerns. */
export const APP_LOOK: Record<AppId, { icon: AppIcon; accent: string }> = {
  slack: { icon: MessagesSquare, accent: "var(--sol-magenta)" },
  github: { icon: trackerGlyph("github"), accent: "var(--sol-violet)" },
  gmail: { icon: Mail, accent: "var(--sol-red)" },
  linear: { icon: trackerGlyph("linear"), accent: "var(--sol-blue)" },
  kaneo: { icon: trackerGlyph("kaneo"), accent: "var(--sol-green)" },
  jira: { icon: trackerGlyph("jira"), accent: "var(--sol-cyan)" },
  notion: { icon: NotebookText, accent: "var(--sol-yellow)" },
  sentry: { icon: Bug, accent: "var(--sol-orange)" },
  posthog: { icon: ChartLine, accent: "var(--sol-cyan)" },
  app: { icon: Plug, accent: "var(--sol-green)" },
};

/** How each tracker an issue link can name is drawn, by its id: the synced
 *  providers' look from APP_LOOK, and Basecamp, whose links are read from an
 *  address and never synced. An id not listed here draws the plug. */
export const TRACKER_LOOK: Record<string, { icon: AppIcon; accent: string } | undefined> = {
  github: APP_LOOK.github,
  linear: APP_LOOK.linear,
  kaneo: APP_LOOK.kaneo,
  jira: APP_LOOK.jira,
  basecamp: { icon: trackerGlyph("basecamp"), accent: "var(--sol-yellow)" },
};
