// The small tags of a session's row: where its work is on its way to production, and its project.
import { StyleSheet, View as RNView } from 'react-native';
import { sentence } from '@codecast/shared/changeLifecycle';
import { useT } from '@codecast/web/hooks/useI18n';
import type { SessionShip } from '@codecast/web/lib/ship/sessionShip';
import { changeColor } from '@/lib/changeColor';
import { RepoIconOrDot } from '@/components/RepoIconMark';
import { projectColor } from '@/components/sessionFormat';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';

/** Where a session's work is on its way to production, as a small tag in its tone. */
export function ShipTag({ ship }: { ship: SessionShip }) {
  const Theme = useTheme();
  const t = useT();
  // A change wears its own word and tone; a run with no change record, its own.
  const color = ship.now ? changeColor(Theme, ship.now.tone) : { working: Theme.blue, agent: Theme.orange, session: Theme.violet, you: Theme.yellow, wait: Theme.yellow, ok: Theme.green, bad: Theme.red }[ship.tone];
  const words = ship.now ? sentence(t(ship.now.word)) : ship.words;
  return (
    <RNView style={tagStyles.tag}>
      <RNView style={[tagStyles.dot, { backgroundColor: color }]} />
      <RNText style={[tagStyles.text, { color, fontWeight: '600' }]} numberOfLines={1}>{words}</RNText>
    </RNView>
  );
}

/** A project's name in quiet ink, led by its repo's icon or its colour as a dot. Inbox rows and search hits draw it. */
export function ProjectTag({ name, maxFontSizeMultiplier, repo }: { name: string; maxFontSizeMultiplier?: number; /** The session whose repo may have an icon, which takes the dot's place. */ repo?: object }) {
  return (
    <RNView style={tagStyles.tag}>
      <RepoIconOrDot repo={repo} fallback={<RNView style={[tagStyles.dot, { backgroundColor: projectColor(name) }]} />} />
      <RNText style={tagStyles.text} numberOfLines={1} maxFontSizeMultiplier={maxFontSizeMultiplier}>{name}</RNText>
    </RNView>
  );
}

export const tagStyles = themedStyles((Theme) => StyleSheet.create({
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  text: {
    fontSize: 12,
    color: Theme.textMuted0,
    maxWidth: 160,
  },
}));
