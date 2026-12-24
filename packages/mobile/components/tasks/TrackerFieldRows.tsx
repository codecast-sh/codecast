// A synced task's tracker fields on the task screen, read-only: the rows web's task page draws
// (web/components/tasks/TrackerFields), from the same description (shared/contracts/trackerFields) and the same store
// collection. One renderer per type, only the fields that hold a value. A link opens the tracker's own page in the
// outside browser: it is not a codecast page, so the phone has no screen of its own for it.
import { StyleSheet, TouchableOpacity } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text, View } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { openInBrowser } from '@/lib/links';
import type { ShownTrackerField } from '@codecast/shared/contracts/trackerFields';
import { useLocale, useT } from '@codecast/web/hooks/useI18n';
import { useTrackerFields } from '@codecast/web/hooks/useTrackerFields';
import { trackerDateText, trackerNumberText } from '@codecast/web/lib/trackerFieldFormat';

function FieldValue({ shown, locale }: { shown: ShownTrackerField; locale: string }) {
  const theme = useTheme();
  const { spec, value } = shown;
  switch (spec.type) {
    case 'number':
      return <Text style={styles.value}>{trackerNumberText(value.number!, locale)}</Text>;
    case 'date':
      return <Text style={styles.value}>{trackerDateText(value.date!, locale)}</Text>;
    case 'choice':
      return (
        <View style={styles.chip}>
          <Text style={styles.chipText} numberOfLines={1}>{value.text}</Text>
        </View>
      );
    case 'link':
      return value.url ? (
        <TouchableOpacity
          style={styles.link}
          onPress={() => void openInBrowser(value.url!)}
          activeOpacity={0.6}
          accessibilityRole="link"
          accessibilityLabel={value.text}
          testID={`tracker-field-link-${spec.key}`}
        >
          <Text style={[styles.value, styles.linkText]} numberOfLines={1}>{value.text}</Text>
          <Feather name="external-link" size={12} color={theme.textMuted} />
        </TouchableOpacity>
      ) : (
        <Text style={styles.value} numberOfLines={1}>{value.text}</Text>
      );
    default:
      return <Text style={styles.value} numberOfLines={1}>{value.text}</Text>;
  }
}

/** The tracker's own fields for a synced task; nothing for a task with none. */
export function TrackerFieldRows({ task }: { task: { _id?: string; external?: { provider: string } | null } }) {
  const t = useT();
  const locale = useLocale();
  const fields = useTrackerFields(task);
  if (fields.length === 0) return null;
  return (
    <View style={styles.rows} testID="tracker-fields">
      {fields.map((shown) => (
        <View key={shown.spec.key} style={styles.row} testID={`tracker-field-${shown.spec.key}`}>
          <Text style={styles.label} numberOfLines={1}>{t(shown.spec.label)}</Text>
          <View style={styles.valueBox}>
            <FieldValue shown={shown} locale={locale} />
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = themedStyles((theme) =>
  StyleSheet.create({
    rows: { marginBottom: Spacing.sm },
    row: { flexDirection: 'row', alignItems: 'center', minHeight: 32, gap: Spacing.sm },
    label: { width: 96, fontSize: 12, color: theme.textMuted0 },
    valueBox: { flex: 1, flexDirection: 'row', alignItems: 'center', minWidth: 0 },
    value: { fontSize: 13, color: theme.textMuted, flexShrink: 1 },
    linkText: { color: theme.cyan },
    link: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 32, flexShrink: 1 },
    chip: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.border, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 1, flexShrink: 1 },
    chipText: { fontSize: 12, color: theme.textMuted },
  }),
);
