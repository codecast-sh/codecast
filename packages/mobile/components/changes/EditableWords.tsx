// Words a person may change where they stand: a change's title and its summary. Closed it draws `children`; open it is
// the text itself, with a check to keep it and a cross to leave it as it was.
import { useRef, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView, type StyleProp, type TextInput as RNTextInput, type TextStyle } from 'react-native';
import Feather from '@/components/glyphs/Feather';
import { useT } from '@codecast/web/hooks/useI18n';
import { TextInput } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';

export function EditableWords({ value, label, style, onSave, children, testID }: {
  value: string; label: string; style: StyleProp<TextStyle>; onSave: (text: string) => void;
  /** The closed look; `edit` opens the text. */
  children: (edit: () => void) => ReactNode;
  testID: string;
}) {
  const Theme = useTheme();
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const input = useRef<RNTextInput>(null);
  if (draft === null) return <>{children(() => setDraft(value))}</>;
  const said = draft.trim();
  const keep = () => {
    setDraft(null);
    if (said && said !== value.trim()) onSave(said);
  };
  return (
    <RNView style={styles.box} testID={testID}>
      <TextInput ref={input} value={draft} onChangeText={setDraft} multiline autoFocus style={[style, styles.input]} accessibilityLabel={label} testID={`${testID}-input`} />
      <RNView style={styles.acts}>
        <TouchableOpacity style={styles.act} onPress={() => setDraft(null)} accessibilityRole="button" accessibilityLabel={t('Cancel')} testID={`${testID}-cancel`}><Feather name="x" size={18} color={Theme.textMuted} /></TouchableOpacity>
        <TouchableOpacity style={[styles.act, !said && styles.off]} onPress={keep} disabled={!said} accessibilityRole="button" accessibilityLabel={t('Save')} accessibilityState={{ disabled: !said }} testID={`${testID}-save`}><Feather name="check" size={18} color={Theme.blue} /></TouchableOpacity>
      </RNView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  box: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border, backgroundColor: Theme.card, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm, marginBottom: Spacing.md },
  input: { marginBottom: 0, padding: 0, color: Theme.text },
  acts: { flexDirection: 'row', justifyContent: 'flex-end', marginRight: -Spacing.md },
  act: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  off: { opacity: 0.35 },
}));
