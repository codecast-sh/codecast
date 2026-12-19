import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { themedStyles, useTheme } from '@/constants/Theme';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { CLAUDE_PROFILE_COLORS, CLAUDE_PROFILE_ICONS, CLAUDE_PROFILE_ICON_LABELS, type ClaudeProfileColor } from '@codecast/shared/contracts/claudeProfileLook';

/** The icon set as a strip: the picked icon shows in `color`, the rest muted,
 *  and picking the one already picked clears it (onPick gets ''). A Claude
 *  profile's look and a project's icon both pick from this strip. */
export function ProfileIconStrip({ picked, color, onPick }: { picked: string | undefined; color: ClaudeProfileColor | null; onPick: (icon: string) => void }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.strip}>
      {CLAUDE_PROFILE_ICONS.map((icon) => {
        const selected = picked === icon;
        return (
          <TouchableOpacity
            key={icon}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={CLAUDE_PROFILE_ICON_LABELS[icon]}
            onPress={() => onPick(selected ? '' : icon)}
            style={[styles.iconBtn, selected && styles.iconBtnOn]}
          >
            <ClaudeProfileMark icon={icon} color={selected ? color : null} size={16} />
          </TouchableOpacity>
        );
      })}
    </ScrollView>
  );
}

/** The palette as a strip; picking the color already picked clears it (onPick gets ''). */
export function ProfileColorStrip({ color, onPick }: { color: string | null; onPick: (color: string) => void }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.strip}>
      {CLAUDE_PROFILE_COLORS.map((name) => (
        <TouchableOpacity
          key={name}
          accessibilityRole="radio"
          accessibilityState={{ selected: color === name }}
          accessibilityLabel={name}
          onPress={() => onPick(color === name ? '' : name)}
          style={[styles.dot, { backgroundColor: Theme[name] }, color === name && { borderColor: Theme.text }]}
        />
      ))}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  strip: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  iconBtn: { padding: 7, borderRadius: 8, borderWidth: 1, borderColor: 'transparent' },
  iconBtnOn: { borderColor: Theme.border, backgroundColor: Theme.bg },
  dot: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: 'transparent' },
}));
