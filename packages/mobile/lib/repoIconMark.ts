// What the phone draws for a repo's icon, decided with no React Native in it
// (components/RepoIconMark draws it). The same views the web tile draws: the
// daemon's guessed PNG (a storage object, drawn as a picture and nothing else),
// or the person's pick (a glyph, an emoji, an uploaded image). A repo with no icon, or whose person
// chose the letter tile, draws nothing here and the row keeps its colored dot.
import type { RepoIconView } from '@codecast/shared/contracts/repoIcon';
import type { ClaudeProfileIcon } from '@codecast/shared/contracts/claudeProfileLook';

export type RepoMarkSpec =
  | { kind: 'glyph'; icon: ClaudeProfileIcon }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'image'; storageId: string };

export function repoMarkSpec(view: RepoIconView | null | undefined): RepoMarkSpec | null {
  if (!view || view.kind === 'letter') return null;
  if (view.kind === 'guess') return { kind: 'image', storageId: view.storageId };
  const icon = view.icon;
  if (icon.kind === 'glyph') return { kind: 'glyph', icon: icon.icon };
  if (icon.kind === 'emoji') return { kind: 'emoji', emoji: icon.emoji };
  return { kind: 'image', storageId: icon.storageId };
}

/** The choice a glyph pick stores; picking the one already picked (an empty icon) goes back to the guess. */
export const repoGlyphChoice = (icon: string): string => (icon ? `glyph:${icon}` : 'guess');
