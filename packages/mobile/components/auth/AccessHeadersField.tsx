// The optional "Access headers" rows of the sign-in screen's server form: the
// name/value pairs a self-hosted server's access proxy wants (Cloudflare
// Access, Pangolin). A saved value is never shown again: its field stays
// empty with "Saved" in it, and typing replaces it.

import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Text, TextInput } from '@/components/Themed';
import { BorderRadius, FontSize, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { MAX_ACCESS_HEADERS } from '@/lib/accessHeaders';

/** A row of the form. `saved` is the stored value, used while `value` is empty. */
export type HeaderRow = { name: string; value: string; saved?: string };

export function AccessHeadersField({ rows, onChange, disabled }: { rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void; disabled?: boolean }) {
  const Theme = useTheme();
  const add = () => onChange([...rows, { name: '', value: '' }]);

  if (rows.length === 0) {
    return (
      <TouchableOpacity onPress={add} disabled={disabled} hitSlop={8} style={styles.addRow}>
        <Text style={styles.addText}>Add access headers</Text>
      </TouchableOpacity>
    );
  }

  const edit = (i: number, patch: Partial<HeaderRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>Access headers</Text>
      {rows.map((row, i) => (
        <View key={i} style={styles.row}>
          <TextInput
            style={[styles.input, styles.name]}
            placeholder="Name"
            placeholderTextColor={Theme.inputPlaceholder}
            value={row.name}
            onChangeText={(name) => edit(i, { name })}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!disabled}
            accessibilityLabel={`Header ${i + 1} name`}
          />
          <TextInput
            style={[styles.input, styles.value]}
            placeholder={row.saved ? 'Saved' : 'Value'}
            placeholderTextColor={Theme.inputPlaceholder}
            value={row.value}
            onChangeText={(value) => edit(i, { value })}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            editable={!disabled}
            accessibilityLabel={`Header ${i + 1} value`}
          />
          <TouchableOpacity
            onPress={() => onChange(rows.filter((_, j) => j !== i))}
            disabled={disabled}
            hitSlop={8}
            accessibilityLabel={`Remove header ${row.name || i + 1}`}
          >
            <Ionicons name="close" size={18} color={Theme.textMuted} />
          </TouchableOpacity>
        </View>
      ))}
      {rows.length < MAX_ACCESS_HEADERS && (
        <TouchableOpacity onPress={add} disabled={disabled} hitSlop={8} style={styles.addRow}>
          <Text style={styles.addText}>Add header</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  wrap: {
    gap: Spacing.xs,
  },
  label: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    marginTop: Spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  input: {
    backgroundColor: Theme.inputBg,
    borderWidth: 1,
    borderColor: Theme.inputBorder,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    fontSize: FontSize.sm,
    color: Theme.text,
  },
  name: {
    flex: 1,
  },
  value: {
    flex: 1.3,
  },
  addRow: {
    alignSelf: 'flex-start',
    paddingVertical: Spacing.xs,
  },
  addText: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    textDecorationLine: 'underline',
  },
}));
