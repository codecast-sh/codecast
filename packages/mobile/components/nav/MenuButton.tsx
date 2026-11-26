import { StyleSheet, TouchableOpacity, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { setAppMenuOpen } from '@/lib/appMenu';
import { useMenuSignals } from '@/components/nav/Places';

/** The ☰ at the top left of every tab and of a conversation's panel: it opens
 *  the app menu. It carries what waits behind it, the decisions on you as a
 *  count and a live huddle as a green dot, so the menu has a reason to be
 *  opened before anyone knows what is in it. `onPress` replaces the default
 *  open where the menu lives elsewhere (a conversation's panel leaves for it). */
export function MenuButton({ onPress }: { onPress?: () => void }) {
  const Theme = useTheme();
  const { waiting, live } = useMenuSignals();
  const label = ['Menu', waiting ? `${waiting} to decide` : '', live ? 'a call is live' : ''].filter(Boolean).join(', ');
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
      accessibilityLabel={label}
    >
      <Feather name="menu" size={21} color={Theme.text} />
      {waiting > 0 && (
        <View style={[styles.count, { backgroundColor: Theme.orange }]}>
          <Text style={styles.countText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{waiting > 99 ? '99+' : waiting}</Text>
        </View>
      )}
      {live && <View style={[styles.live, { backgroundColor: Theme.green, borderColor: Theme.bg }]} />}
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
  count: {
    position: 'absolute',
    top: -2,
    right: -8,
    minWidth: 17,
    height: 17,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  countText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '700',
  },
  live: {
    position: 'absolute',
    bottom: 2,
    right: -3,
    width: 9,
    height: 9,
    borderRadius: 5,
    borderWidth: 1.5,
  },
}));
