import { StyleSheet, TouchableOpacity, View, type LayoutChangeEvent } from 'react-native';
import { Text } from '@/components/Themed';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { MODEL_FONT_CAP } from '@/lib/modelSheetLayout';
import { ClaudeProfileMark } from '@/components/ClaudeProfileMark';
import { claudeProfileModelLabel, type ResolvedClaudeProfileLook } from '@codecast/shared/contracts/claudeProfileLook';

/** What the new-session sheet offers on one machine for an agent with profiles
 *  (Claude Code, Codex): the profiles it can start (looks resolved) and the pick so far. */
export interface ClaudeProfileScope {
  profiles: Array<ResolvedClaudeProfileLook & { models: Array<{ id: string; name?: string }> }>;
  /** The chosen profile's id, null for the default account. */
  profile: string | null;
  /** The chosen model's id within that profile, null for the profile's own default. */
  model: string | null;
  onPick: (pick: { profile: string | null; model: string | null }) => void;
}

function Row({ active, onPress, onLayout, children }: { active: boolean; onPress: () => void; onLayout?: (e: LayoutChangeEvent) => void; children: React.ReactNode }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={styles.row} activeOpacity={0.6} onPress={onPress} onLayout={onLayout}>
      {children}
      {active && <FontAwesome name="check" size={13} color={Theme.cyan} />}
    </TouchableOpacity>
  );
}

// Every text here takes the cap of the model rows beside it (ModelEffortSheet). That is more than looks: React Native
// remembers a text's measured size without its cap, so an uncapped "Default" lends its height to the capped one below.

/** Default and each profile. A profile pick keeps the sheet open on its models. `onRow` hears where each row lies, by its place in the list. */
export function ClaudeProfileSheetRows({ scope, onRow }: { scope: ClaudeProfileScope; onRow?: (index: number, e: LayoutChangeEvent) => void }) {
  return (
    <>
      <Text style={styles.label} maxFontSizeMultiplier={CHROME_FONT_CAP}>Profile</Text>
      <Row active={!scope.profile} onLayout={(e) => onRow?.(0, e)} onPress={() => { if (scope.profile) scope.onPick({ profile: null, model: null }); }}>
        <Text style={[styles.name, !scope.profile && styles.nameActive, { flex: 1 }]} maxFontSizeMultiplier={MODEL_FONT_CAP}>Default</Text>
      </Row>
      {scope.profiles.map((p, i) => (
        <Row key={p.id} active={scope.profile === p.id} onLayout={(e) => onRow?.(i + 1, e)} onPress={() => { if (scope.profile !== p.id) scope.onPick({ profile: p.id, model: null }); }}>
          <ClaudeProfileMark icon={p.icon} color={p.color} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.name, scope.profile === p.id && styles.nameActive]} numberOfLines={1} maxFontSizeMultiplier={MODEL_FONT_CAP}>{p.name}</Text>
            {p.name !== p.id && <Text style={styles.id} numberOfLines={1} maxFontSizeMultiplier={MODEL_FONT_CAP}>{p.id}</Text>}
          </View>
        </Row>
      ))}
    </>
  );
}

/** The chosen profile's own models, by id with the display name beside it. */
export function ClaudeProfileModelSheetRows({ scope, onDone }: { scope: ClaudeProfileScope; onDone: () => void }) {
  const profile = scope.profiles.find((p) => p.id === scope.profile);
  if (!profile) return null;
  const choose = (model: string | null) => {
    if (model !== scope.model) scope.onPick({ profile: profile.id, model });
    onDone();
  };
  return (
    <>
      <Text style={styles.label} maxFontSizeMultiplier={CHROME_FONT_CAP}>Model</Text>
      <Row active={!scope.model} onPress={() => choose(null)}>
        <Text style={[styles.name, !scope.model && styles.nameActive, { flex: 1 }]} maxFontSizeMultiplier={MODEL_FONT_CAP}>Default</Text>
      </Row>
      {profile.models.map((m) => {
        const { id, name } = claudeProfileModelLabel(m);
        return (
          <Row key={id} active={scope.model === id} onPress={() => choose(id)}>
            <View style={{ flex: 1 }}>
              <Text style={[styles.id, styles.modelId, scope.model === id && styles.nameActive]} numberOfLines={1} maxFontSizeMultiplier={MODEL_FONT_CAP}>{id}</Text>
              {name && <Text style={styles.id} numberOfLines={1} maxFontSizeMultiplier={MODEL_FONT_CAP}>{name}</Text>}
            </View>
          </Row>
        );
      })}
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  label: { fontSize: 10, fontWeight: '700', letterSpacing: 1.2, textTransform: 'uppercase', color: Theme.textDim, marginTop: 6, marginBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9 },
  name: { fontSize: 15, fontWeight: '500', color: Theme.text },
  nameActive: { color: Theme.cyan, fontWeight: '600' },
  id: { fontSize: 12, color: Theme.textMuted, marginTop: 1 },
  modelId: { fontSize: 14, color: Theme.text, marginTop: 0 },
}));
