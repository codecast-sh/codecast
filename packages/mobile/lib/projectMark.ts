// What the phone draws for a project's mark, decided with no React Native in
// it (components/projects/ProjectMark draws it). The same rule as the web's
// ProjectMark: the icon its people set (a glyph from the Claude profile icon
// set in the project's color, an emoji, an uploaded image), else the colored
// diamond. A stored icon that does not parse draws the default.
import type { ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';
import { parseProjectIcon } from '@codecast/shared/contracts/projectIcon';

export type ProjectMarkSpec =
  | { kind: 'default'; color: string }
  | { kind: 'glyph'; icon: ClaudeProfileIcon; color: string }
  | { kind: 'emoji'; emoji: string; color: string }
  | { kind: 'image'; storageId: string; color: string };

/** `palette` maps a color name to its ink; `hashed` is the color for a project
 *  that has none (a stable pick from its title). */
export function projectMarkSpec(
  project: { icon?: string | null; color?: string | null; title?: string | null },
  palette: Record<string, string | undefined>,
  hashed: (title: string) => string,
): ProjectMarkSpec {
  const color = (project.color && palette[project.color]) || hashed(project.title ?? '');
  const icon = parseProjectIcon(project.icon);
  if (!icon) return { kind: 'default', color };
  if (icon.kind === 'glyph') return { kind: 'glyph', icon: icon.icon, color };
  if (icon.kind === 'emoji') return { kind: 'emoji', emoji: icon.emoji, color };
  return { kind: 'image', storageId: icon.storageId, color };
}

/** The project a By project (or By goal) section is, from its collapse key
 *  (lib/inboxLensGroups: `<mode>_project:<id>`); null for any other section. */
export function projectIdOfSection(section: string): string | null {
  const m = /^(?:project|goal)_project:(.+)$/.exec(section);
  return m ? m[1] : null;
}
