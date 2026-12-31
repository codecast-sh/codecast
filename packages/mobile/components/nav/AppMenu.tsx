import { ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { setAppMenuOpen } from '@/lib/appMenu';
import { Layouts } from '@/components/nav/Layouts';
import { Places } from '@/components/nav/Places';

/** The app menu, the slide-out behind every tab: the places, grouped as the
 *  desktop's left rail groups them, then the saved layouts. Filtering, grouping and sorting the
 *  inbox live in the inbox's own control row. */
export function AppMenu() {
  useTheme();
  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom', 'left']}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        <Places onLeave={() => setAppMenuOpen(false)} />
        <Layouts onLeave={() => setAppMenuOpen(false)} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: Theme.bgAlt,
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: Spacing.sm,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.lg,
  },
}));
