import { ReactNode } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useTitlebarHead } from "../hooks/useTitlebarHead";
import { useIsModernStyle } from "../hooks/useVisualStyle";

// A route is "full-width" when the page owns its entire canvas — its own scroll
// container, width, padding, and sometimes its own background (the zinc-themed
// sessions / admin pages). Those render bare. Every *other* view gets the shared
// PageShell so it is consistently inset from the chrome and centered.
//
// This is the single source of truth for that classification, shared by the tab
// shell (TabContent) and the legacy non-tab path (DashboardLayout) so a page can
// never pad in one render mode and go edge-to-edge in the other.
const FULL_WIDTH_PATTERNS: RegExp[] = [
  /^\/conversation\//,
  /^\/commit\//,
  /^\/pr\//,
  // Browsing a repository: history, source and blame all own their canvas.
  /^\/repo(\/|$)/,
  /^\/inbox(\/|$)/,
  // The Decisions list, its stepper, a decision's document page and a stack own their canvas.
  /^\/decisions(\/|$)/,
  // The trial's review page: a card list beside the card, each its own scroll.
  /^\/trial$/,
  // The flows app owns its canvas: six stations side by side, each its own scroll.
  // Its settings page is the same floor, with its own index and scroll.
  // A trace (LX4) is the same canvas: the map beside the story.
  // A project's workspace (line-workspace.md LW1) owns its canvas too.
  /^\/(line|flows)(\/[^/]+|\/trace\/[^/]+)?$/,
  // Chat owns its whole canvas: three columns, each with its own scroll region.
  /^\/chat(\/|$)/,
  // The public rooms are the same three column surface.
  /^\/community(\/|$)/,
  // The Threads inbox: its own header and scroll region, chat-style.
  /^\/threads(\/|$)/,
  // Calls too: list · transcript · chat rail, each its own scroll region.
  /^\/calls(\/|$)/,
  /^\/tasks(\/|$)/,
  /^\/workflows(\/|$)/,
  /^\/routines(\/|$)/,
  /^\/triggers(\/|$)/,
  /^\/schedules(\/|$)/,
  /^\/plans(\/|$)/,
  /^\/docs(\/|$)/,
  /^\/capabilities$/,
  // Agent features: a category rail beside a card grid, its own scroll.
  /^\/agent-features$/,
  // The resource monitor: strip, table and review drawer, each its own scroll.
  /^\/resources$/,
  /^\/crosstalk$/,
  // A browser pane is all content: its own 32px address strip, then the page.
  /^\/browser$/,
  /^\/simulator$/,
  /^\/org(\/|$)/,
  // The daily edition and the list of changes each set their own column and scroll themselves.
  /^\/edition$/,
  /^\/changes$/,
  // One change: its header bar spans the pane, its column is its own.
  /^\/changes\/[^/]+$/,
  // Deploys: targets across the top, then one column or two, each its own scroll.
  /^\/deploys$/,
  // Prompts: a column per person, each its own scroll region.
  /^\/prompts$/,
  /^\/goals(\/|$)/,
  // /vault is the team Vault; its old /vault?f=… Files links redirect to /files.
  /^\/files(\/|$)/,
  /^\/vault(\/|$)/,
  /^\/projects(\/|$)/,
  /^\/windows(\/|$)/,
  // Self-contained full-bleed pages: own dark background + wide (1200–1600px)
  // layouts and internal scroll regions. Centering them in a padded column
  // would break them.
  /^\/sessions(\/|$)/,
  // The session map: one zoomable canvas, edge to edge (components/sessionMap).
  /^\/map$/,
  /^\/anchor(\/|$)/,
  /^\/admin\//,
  // Agent config: file list + editor, owns its canvas the way /sessions does.
  /^\/config(\/|$)/,
  // Memory: project rail + map/index + editor, owns its canvas.
  /^\/memory(\/|$)/,
  // Evals: its own nav, wall and charts edge to edge, each view its own scroll.
  /^\/evals(\/|$)/,
  // Ops: its own tab bar, then a table, a timeline or a player edge to edge.
  /^\/ops(\/|$)/,
  // A mod's pane: its own header and scroll, edge to edge (components/mods).
  /^\/m\//,
  // Mod objects: a kind's list (its own wide column) and one object's page.
  /^\/objects\//,
  /^\/o\//,
];

// Shell pages that, in the Modern style, draw the shared page header
// (components/ui/page-header PageFrame): the bar spans the pane and the page
// scrolls its own column under it, so PageShell steps aside. Classic and
// Minimal keep them in the shell.
const MODERN_CANVAS = /^\/(notifications|pages|artifacts|feed|team\/activity|expectations|week|mods|priorities)$/;

export function ownsCanvasInModern(pathname: string): boolean {
  return MODERN_CANVAS.test(routePath(pathname));
}

function routePath(pathname: string): string {
  return (pathname || "").split("?")[0].split("#")[0];
}

export function isFullWidthRoute(pathname: string): boolean {
  return FULL_WIDTH_PATTERNS.some((re) => re.test(routePath(pathname)));
}

// Per-route content width. Most reading/list views want a comfortable column;
// the team page packs wider cards.
function pageMaxWidth(pathname: string): string {
  const p = routePath(pathname);
  if (p === "/team" || p.startsWith("/team/")) return "max-w-6xl";
  if (p === "/pages" || p === "/artifacts") return "max-w-6xl"; // card grid wants the wider column
  if (p === "/priorities") return "max-w-[1280px]"; // titles, state marks and the 10-day strips side by side
  return "max-w-4xl";
}

// Zen mode: a page with no header row pinned at the top has nothing to stand
// in as the titlebar (hooks/useTitlebarHead), so it lends an empty one, a
// strip level with the zen corner. It is mounted only in zen, so the headered
// pages pay nothing.
// A page whose header scrolls with its content lends one too: a header that
// has scrolled away cannot be the titlebar.
export function TitlebarStrip() {
  const zen = useInboxStore((s) => s.clientState.ui?.zen_mode ?? false);
  const titlebarRef = useTitlebarHead<HTMLDivElement>();
  if (!zen) return null;
  return <div ref={titlebarRef} className="titlebar-strip shrink-0" />;
}

// The global page frame for non-full-width views: one scroll container, symmetric
// edge padding, and a centered max-width column. `data-main-scroll` marks it as
// the page's primary scroller (same marker the inbox and old non-tab path use).
export function PageShell({
  pathname,
  children,
}: {
  pathname: string;
  children: ReactNode;
}) {
  const modern = useIsModernStyle();
  if (modern && ownsCanvasInModern(pathname)) return <>{children}</>;
  return (
    <div className="h-full flex flex-col">
      <TitlebarStrip />
      <div
        data-main-scroll
        className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 lg:px-8 py-6"
      >
        <div className={`mx-auto w-full ${pageMaxWidth(pathname)}`}>{children}</div>
      </div>
    </div>
  );
}
