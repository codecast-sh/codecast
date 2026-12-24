// How each app is drawn: a lucide glyph and an accent. Pure data with no hook
// or browser import, so the phone reads the same table (it draws the glyph
// natively, components/marks WebIcon) and no surface keeps a second copy.
import type { ComponentType, CSSProperties } from "react";
import { Bug, ChartLine, GitPullRequest, Kanban, ListChecks, Mail, MessagesSquare, NotebookText, Plug } from "lucide-react";
import type { AppId } from "@codecast/shared/contracts";

/** Icons are drawn in their app's accent, so the type has to allow a style.
 *  Every value here is a lucide icon, which takes both. */
type AppIcon = ComponentType<{ className?: string; style?: CSSProperties }>;

/** Per-app render identity. Web-only on purpose — the shared descriptor stays
 *  free of render concerns. */
export const APP_LOOK: Record<AppId, { icon: AppIcon; accent: string }> = {
  slack: { icon: MessagesSquare, accent: "var(--sol-magenta)" },
  github: { icon: GitPullRequest, accent: "var(--sol-violet)" },
  gmail: { icon: Mail, accent: "var(--sol-red)" },
  linear: { icon: ListChecks, accent: "var(--sol-blue)" },
  kaneo: { icon: Kanban, accent: "var(--sol-green)" },
  notion: { icon: NotebookText, accent: "var(--sol-yellow)" },
  sentry: { icon: Bug, accent: "var(--sol-orange)" },
  posthog: { icon: ChartLine, accent: "var(--sol-cyan)" },
  app: { icon: Plug, accent: "var(--sol-green)" },
};
