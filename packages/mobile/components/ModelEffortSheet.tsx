import { useEffect, useState, type ComponentProps } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { themedStyles, useTheme } from '@/constants/Theme';
import { Text } from '@/components/Themed';
import { Feather, FontAwesome } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { BottomSheet } from '@/components/BottomSheet';
import type { ModelOption } from '@codecast/shared/contracts';
import { modelStepOp } from '@codecast/shared/contracts/modelPreferences';
import { Theme } from '../constants/Theme';
import { useDefaultModelPin, useModelPreference } from '@codecast/web/hooks/useModelPreferences';
import { ClaudeProfileModelSheetRows, ClaudeProfileSheetRows, type ClaudeProfileScope } from '@/components/ClaudeProfileSheetRows';

// The model/effort bottom sheet, shared by the session-header switcher chip
// (live + blank rails) and the new-session sheet's launch picker. It renders a
// rail it is handed and reports one selection at a time; deciding what the rail
// contains and what a pick means stays with the caller. The pencil in the
// model heading opens the person's own arrangement of the list (star, hide,
// move, pin as default: users.model_preferences and users.default_models, the
// same rule the web picker applies); the eye-off count lists what they hid.
export function ModelEffortSheet({
  visible,
  onClose,
  models,
  efforts,
  modelKey,
  // null = the "default" stop (no effort pinned).
  effortKey,
  onSelect,
  profileScope,
  agentType,
  hidden = [],
}: {
  visible: boolean;
  onClose: () => void;
  models: ModelOption[];
  efforts: string[];
  modelKey: string;
  effortKey: string | null;
  onSelect: (sel: { model?: string; effort?: string }) => void;
  /** New-session sheet, an agent with profiles (Claude Code, Codex) on a
   *  machine that can start them: a profile list above the models, which then
   *  become the chosen profile's own. */
  profileScope?: ClaudeProfileScope;
  /** The client the rail belongs to: given, the rows can be starred, hidden, moved and pinned. */
  agentType?: string;
  /** The models the person hid (rail.hidden, or the inventory ones the head dropped). */
  hidden?: ModelOption[];
}) {
  const Theme = useTheme();
  const [manage, setManage] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const prefs = useModelPreference(agentType);
  const { defaultKey, setDefault } = useDefaultModelPin(agentType);
  const shown = models.filter((m) => m.key !== 'default').map((m) => m.key);
  /** Whether a step changes the list: not at an end, nor across the line under the starred models. */
  const canStep = (key: string, dir: 1 | -1) => modelStepOp(prefs.pref, shown, key, dir) !== undefined;
  // A sheet opens plain: closing it, by any path, leaves arranging and the hidden list.
  useEffect(() => {
    if (visible) return;
    setManage(false);
    setShowHidden(false);
  }, [visible]);
  const nameOf = (key: string) => [...models, ...hidden].find((m) => m.key === key)?.label ?? key;

  const pick = (sel: { model?: string; effort?: string }) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onClose();
    onSelect(sel);
  };

  return (
    <BottomSheet visible={visible} onClose={onClose}>
      {profileScope && <ClaudeProfileSheetRows scope={profileScope} />}
      {profileScope?.profile ? <ClaudeProfileModelSheetRows scope={profileScope} onDone={onClose} /> : (
        <View style={styles.headingRow}>
          <Text style={styles.sectionLabel}>Model</Text>
          {!!agentType && (
            <TouchableOpacity onPress={() => setManage((v) => !v)} hitSlop={10} accessibilityLabel="Arrange models" accessibilityState={{ selected: manage }}>
              <Feather name="edit-2" size={14} color={manage ? Theme.cyan : Theme.textDim} />
            </TouchableOpacity>
          )}
        </View>
      )}
      {!profileScope?.profile && models.map((m) => {
        const active = m.key === modelKey;
        const arranged = manage && !!agentType && m.key !== 'default';
        // The default row names the model pinned as the default, as the web's does.
        const label = m.key === 'default' && defaultKey ? nameOf(defaultKey) : m.label;
        const hint = m.key === 'default' && defaultKey ? 'Your default' : m.hint;
        return (
          <TouchableOpacity
            key={m.key}
            style={styles.modelRow}
            activeOpacity={0.6}
            disabled={manage && m.key !== 'default'}
            onPress={() => { if (!active) pick({ model: m.key }); else onClose(); }}
          >
            <View style={{ flex: 1 }}>
              <Text style={[styles.modelLabel, active && styles.modelLabelActive]}>{label}</Text>
              {!!hint && !manage && <Text style={styles.modelHint}>{hint}</Text>}
            </View>
            {arranged ? (
              <View style={styles.tools}>
                <Tool name="star" on={!!prefs.pref?.starred?.includes(m.key)} label="Star" onPress={() => prefs.star(m.key, !prefs.pref?.starred?.includes(m.key))} />
                <Tool name="eye-off" label="Hide" onPress={() => prefs.hide(m.key, true)} />
                <Tool name="bookmark" on={m.key === defaultKey} label="Make default" disabled={!m.cliAlias} onPress={() => setDefault(m.key === defaultKey ? null : m.key)} />
                <Tool name="arrow-up" label="Move up" disabled={!canStep(m.key, -1)} onPress={() => prefs.step(shown, m.key, -1)} />
                <Tool name="arrow-down" label="Move down" disabled={!canStep(m.key, 1)} onPress={() => prefs.step(shown, m.key, 1)} />
              </View>
            ) : (
              <>
                {m.key !== 'default' && prefs.pref?.starred?.includes(m.key) && <FontAwesome name="star" size={11} color={Theme.yellow} />}
                {m.key !== 'default' && m.key === defaultKey && <Feather name="bookmark" size={12} color={Theme.textDim} />}
                {active && <FontAwesome name="check" size={13} color={Theme.cyan} />}
              </>
            )}
          </TouchableOpacity>
        );
      })}
      {!profileScope?.profile && hidden.length > 0 && (
        <>
          <TouchableOpacity style={styles.hiddenToggle} onPress={() => setShowHidden((v) => !v)} hitSlop={6} accessibilityLabel="Hidden models" accessibilityState={{ expanded: showHidden }}>
            <Feather name="eye-off" size={13} color={Theme.textDim} />
            <Text style={styles.hiddenCount}>{hidden.length}</Text>
          </TouchableOpacity>
          {(showHidden || manage) && hidden.map((m) => (
            <TouchableOpacity
              key={m.key}
              style={[styles.modelRow, styles.hiddenRow]}
              activeOpacity={0.6}
              disabled={manage}
              onPress={() => { if (m.key !== modelKey) pick({ model: m.key }); else onClose(); }}
            >
              <View style={{ flex: 1 }}>
                <Text style={[styles.modelLabel, m.key === modelKey && styles.modelLabelActive]}>{m.label}</Text>
                {!!m.hint && !manage && <Text style={styles.modelHint}>{m.hint}</Text>}
              </View>
              {manage ? <View style={styles.tools}><Tool name="eye" label="Show" onPress={() => prefs.hide(m.key, false)} /></View>
                : m.key === modelKey && <FontAwesome name="check" size={13} color={Theme.cyan} />}
            </TouchableOpacity>
          ))}
        </>
      )}
      {/* A rail whose only stop is "default" is no choice at all — opencode
          has no effort flag, so its launch rail is exactly that. */}
      {efforts.some((e) => e !== 'default') && (
        <>
          <View style={styles.divider} />
          <Text style={styles.sectionLabel}>Effort</Text>
          <View style={styles.effortRow}>
            {efforts.map((level) => {
              const active = level === 'default' ? !effortKey : level === effortKey;
              return (
                <TouchableOpacity
                  key={level}
                  style={[styles.effortPill, active && styles.effortPillActive]}
                  activeOpacity={0.6}
                  onPress={() => { if (!active) pick({ effort: level }); else onClose(); }}
                >
                  <Text style={[styles.effortPillText, active && styles.effortPillTextActive]}>{level}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </>
      )}
    </BottomSheet>
  );
}

/** One arrangement control on a model row: an icon the person taps. */
function Tool({ name, label, on = false, disabled = false, onPress }: { name: ComponentProps<typeof Feather>['name']; label: string; on?: boolean; disabled?: boolean; onPress: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} disabled={disabled} hitSlop={6} accessibilityLabel={label} accessibilityState={{ selected: on, disabled }} style={{ opacity: disabled ? 0.3 : 1 }}>
      <Feather name={name} size={16} color={on ? Theme.yellow : Theme.textMuted} />
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  headingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tools: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  hiddenToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
  },
  hiddenCount: {
    fontSize: 12,
    color: Theme.textDim,
  },
  hiddenRow: {
    opacity: 0.6,
  },
  sectionLabel: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1.2,
    textTransform: 'uppercase',
    color: Theme.textDim,
    marginTop: 6,
    marginBottom: 4,
  },
  modelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
  },
  modelLabel: {
    fontSize: 15,
    fontWeight: '500',
    color: Theme.text,
  },
  modelLabelActive: {
    color: Theme.cyan,
    fontWeight: '600',
  },
  modelHint: {
    fontSize: 12,
    color: Theme.textMuted,
    marginTop: 1,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: Theme.border,
    opacity: 0.5,
    marginVertical: 8,
  },
  effortRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  effortPill: {
    flexGrow: 1,
    flexBasis: '22%',
    alignItems: 'center',
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Theme.border + '60',
  },
  effortPillActive: {
    borderColor: Theme.cyan,
    backgroundColor: Theme.cyan + '14',
  },
  effortPillText: {
    fontSize: 13,
    fontWeight: '500',
    color: Theme.textMuted,
  },
  effortPillTextActive: {
    color: Theme.cyan,
    fontWeight: '600',
  },
}));
