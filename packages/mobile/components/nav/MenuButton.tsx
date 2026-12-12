import { StyleSheet, TouchableOpacity } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { themedStyles, useTheme } from '@/constants/Theme';
import { setAppMenuOpen } from '@/lib/appMenu';

/** The ☰ at the top left of every tab and of a conversation's panel: it opens
 *  the app menu, whose rows carry their own counts. `onPress` replaces the
 *  default open where the menu lives elsewhere (a conversation's panel leaves
 *  for it). */
export function MenuButton({ onPress }: { onPress?: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity
      style={styles.button}
      onPress={() => {
        void Haptics.selectionAsync();
        if (onPress) onPress();
        else setAppMenuOpen(true);
      }}
      activeOpacity={0.6}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }}
      accessibilityRole="button"
      accessibilityLabel="Menu"
    >
      <Feather name="menu" size={21} color={Theme.text} />
    </TouchableOpacity>
  );
}

const styles = themedStyles(() => StyleSheet.create({
  button: {
    width: 32,
    height: 32,
    marginLeft: -6,
    alignItems: 'center',
    justifyContent: 'center',
  },
}));
