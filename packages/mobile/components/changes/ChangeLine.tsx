// The change something is part of, as one line over or under its own name: the kind's glyph, the change's id and its
// title, a press from the change. It says nothing of where the change stands, for a screen that says that itself.
import { StyleSheet, TouchableOpacity } from 'react-native';
import FontAwesome from '@/components/glyphs/FontAwesome';
import { Text as RNText } from '@/components/Themed';
import { EntityKindIcon } from '@/components/marks';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { spoken } from '@/lib/spoken';

export function ChangeLine({ id, title, onPress, testID }: { id: string; title: string | null; onPress: () => void; testID: string }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={styles.line} onPress={onPress} hitSlop={{ top: 8, bottom: 8 }} activeOpacity={0.6} accessibilityRole="link" accessibilityLabel={spoken(id, title !== id && title)} testID={testID}>
      <EntityKindIcon type="change" size={13} color={Theme.textMuted} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.id}>{id}</RNText>
      {title && title !== id ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.title} numberOfLines={1}>{title}</RNText> : null}
      <FontAwesome name="angle-right" size={13} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 28, marginBottom: 6 },
  id: { ...codeFont, fontSize: 12, color: Theme.textMuted },
  title: { flexShrink: 1, fontSize: 13, color: Theme.text },
}));
