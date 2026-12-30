// A part of a change that is still being read.
import { ActivityIndicator, StyleSheet, View as RNView } from 'react-native';
import { useT } from '@codecast/web/hooks/useI18n';
import { useTheme } from '@/constants/Theme';

/** `middle`: it is the whole screen's wait, so it stands in the middle of it. */
export function Reading({ middle }: { middle?: boolean }) {
  const Theme = useTheme();
  const t = useT();
  return <RNView style={middle ? styles.middle : styles.reading} accessibilityLabel={t('Loading')} accessibilityState={{ busy: true }} testID="change-reading"><ActivityIndicator size="small" color={Theme.textMuted} /></RNView>;
}

const styles = StyleSheet.create({ reading: { minHeight: 44, alignItems: 'flex-start', justifyContent: 'center' }, middle: { flexGrow: 1, minHeight: 160, alignItems: 'center', justifyContent: 'center' } });
