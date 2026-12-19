import { getLabelColor, getWorkspaceColor } from "./labelColors";

/**
 * A project's colour, in one place. The picker, the cards, the sidebar dots and
 * the breadcrumb all render the same swatch, so the mapping lives here rather
 * than being restated per surface.
 */
export const PROJECT_COLORS = [
  { value: "cyan", label: "Cyan", tw: "bg-sol-cyan", text: "text-sol-cyan" },
  { value: "blue", label: "Blue", tw: "bg-sol-blue", text: "text-sol-blue" },
  { value: "violet", label: "Violet", tw: "bg-sol-violet", text: "text-sol-violet" },
  { value: "green", label: "Green", tw: "bg-sol-green", text: "text-sol-green" },
  { value: "yellow", label: "Yellow", tw: "bg-sol-yellow", text: "text-sol-yellow" },
  { value: "orange", label: "Orange", tw: "bg-sol-orange", text: "text-sol-orange" },
  { value: "red", label: "Red", tw: "bg-sol-red", text: "text-sol-red" },
  { value: "magenta", label: "Magenta", tw: "bg-sol-magenta", text: "text-sol-magenta" },
] as const;

/** Background class for a project's colour; cyan when unset or unknown. */
export function projectColorClass(color?: string): string {
  return PROJECT_COLORS.find((c) => c.value === color)?.tw ?? "bg-sol-cyan";
}

/**
 * The swatch for a project marker. An explicit colour wins; otherwise the title
 * is hashed to a stable one — the same rule the workspace rows follow, and what
 * keeps a rail of projects distinguishable when nobody has picked colours. A
 * shared prefix ("Codecast: …") truncates to the same few characters, so the
 * swatch is doing the telling-apart, not the text.
 */
export function projectDotClass(project: { color?: string; title?: string }, colorOf: typeof getLabelColor = getLabelColor): string {
  if (project.color) return projectColorClass(project.color);
  return colorOf(project.title || "").dot;
}

/** The ink for a project's glyph: the colour as text, by the rule projectDotClass follows. */
export function projectTextClass(project: { color?: string; title?: string }, colorOf: typeof getLabelColor = getLabelColor): string {
  if (project.color) return PROJECT_COLORS.find((c) => c.value === project.color)?.text ?? "text-sol-cyan";
  return colorOf(project.title || "").text;
}

/**
 * The workspace a session belongs to, named the way the sidebar's Workspaces
 * list names it (Sidebar.tsx computedDirectories): a worktree counts as its
 * repository, and a folder under ~/code (src, projects, repos) counts as the
 * repository it sits in. Null when the session has no folder.
 */
export function workspaceNameOf(row: { git_root?: string | null; project_path?: string | null }): string | null {
  const raw = row.git_root || row.project_path;
  if (!raw) return null;
  const path = raw.replace(/\/\.conductor\/[^/]+$/, "").replace(/\/\.[^/]+\/worktrees\/[^/]+$/, "");
  const parts = path.split("/").filter(Boolean);
  const under = parts.findIndex((p) => p === "src" || p === "projects" || p === "repos" || p === "code");
  return (under >= 0 && under < parts.length - 1 ? parts[under + 1] : parts[parts.length - 1]) || null;
}

/**
 * A workspace's colour. Session marks and the sidebar's workspace rows read the
 * same swatch, so a colour seen on a row says which workspace it is in.
 */
export function workspaceColorOf(name: string | null, colorOf: typeof getWorkspaceColor = getWorkspaceColor): { text: string; dot: string } {
  return name ? colorOf(name) : { text: "text-sol-text-muted", dot: "bg-sol-text-dim" };
}
