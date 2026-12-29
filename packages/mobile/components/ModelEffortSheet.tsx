import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { Text } from '@/components/Themed';
import { Feather, FontAwesome } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { BottomSheet } from '@/components/BottomSheet';
import type { ModelOption } from '@codecast/shared/contracts';
import { modelStepOp } from '@codecast/shared/contracts/modelPreferences';
import { Theme } from '../constants/Theme';
import { useDefaultModelPin, useModelPreference } from '@codecast/web/hooks/useModelPreferences';
import { tActive } from '@codecast/shared/i18n';
import { LIST_FADE_HEIGHT, MODEL_CONTROL_SIZE, MODEL_FONT_CAP, heldSheetHeight, modelSheetMaxHeight, profilesHeight, profilesMaxHeight, type RowBox } from '@/lib/modelSheetLayout';
import { useSheetScroll } from '@/lib/useSheetScroll';
import { FadeGradient } from '@/components/CollapsibleBody';
import { ClaudeProfileModelSheetRows, ClaudeProfileSheetRows, type ClaudeProfileScope } from '@/components/ClaudeProfileSheetRows';

/** The "N hidden" row's name among the rows; no model key holds a space. */
const HIDDEN_ROW = 'hidden count';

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
  // The content's height, kept up to date by its layout. Pressing the pencil holds
  // the one at rest until arranging ends: the rows change height with their controls,
  // and the pencil, at the top of a sheet that stands on the screen's foot, would move.
  const measured = useRef<number | null>(null);
  const [held, setHeld] = useState<number | null>(null);
  const list = useSheetScroll();
  const profileList = useSheetScroll();
  // Where the profile rows lie, by their place in the list: its height is chosen so that its edge cuts one of them.
  const [profileRows, setProfileRows] = useState<Array<RowBox | undefined>>([]);
  const onProfileRow = (index: number, e: LayoutChangeEvent) => {
    const { y, height } = e.nativeEvent.layout;
    setProfileRows((rows) => rows[index]?.y === y && rows[index]?.height === height ? rows : Object.assign([...rows], { [index]: { y, height } }));
  };
  const hiddenOpen = showHidden || manage;
  const win = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const cap = modelSheetMaxHeight(win.height, insets.top);
  const prefs = useModelPreference(agentType);
  const { defaultKey, setDefault } = useDefaultModelPin(agentType);
  const shown = models.filter((m) => m.key !== 'default').map((m) => m.key);
  /** Whether a step changes the list: not at an end, nor across the line under the starred models. */
  const canStep = (key: string, dir: 1 | -1) => modelStepOp(prefs.pref, shown, key, dir) !== undefined;
  // A sheet opens plain: closing it, by any path, leaves arranging and the hidden list.
  useEffect(() => {
    if (visible) return;
    setManage(false);
    setHeld(null);
    setShowHidden(false);
    list.reset();
    profileList.reset();
  }, [visible]);
  const toggleManage = () => {
    // Taller rows would push the list back under the finger: the row at the top edge stays where it is.
    list.keepPlace([...models.map((m) => m.key), HIDDEN_ROW, ...(showHidden ? hidden.map((m) => m.key) : [])]);
    setHeld(manage ? null : measured.current);
    setManage(!manage);
  };
  const pressHidden = () => {
    // Opened at the end of a long list, the hidden models would sit below the edge. Arranging lists them already, so the press goes to them.
    if (manage || !showHidden) list.reveal(HIDDEN_ROW, !manage);
    if (!manage) setShowHidden(!showHidden);
  };
  const nameOf = (key: string) => [...models, ...hidden].find((m) => m.key === key)?.label ?? key;

  const pick = (sel: { model?: string; effort?: string }) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    onClose();
    onSelect(sel);
  };
  // Hiding the model in use, or the default, leaves its row listed, so it would look like nothing happened: the button is off and says why.
  const hideBlock = (key: string) => key === modelKey ? tActive('Can\'t hide the model in use') : key === defaultKey ? tActive('Can\'t hide your default') : null;

  return (
    <BottomSheet visible={visible} onClose={onClose} maxHeight={cap}>
      {/* One column that caps at the sheet and holds its height while arranging; the profiles and the models scroll in it. */}
      <View
        style={[styles.content, { height: heldSheetHeight(manage && !profileScope?.profile, held) }]}
        onLayout={(e) => { measured.current = e.nativeEvent.layout.height; }}
      >
      {profileScope && (
        <ScrollView {...profileList.scrollProps} style={[styles.profiles, { maxHeight: profilesHeight(profilesMaxHeight(cap), ['default', ...profileScope.profiles].map((_, i) => profileRows[i])) }]} keyboardShouldPersistTaps="handled">
          <DragArea onLayout={profileList.onContent}><ClaudeProfileSheetRows scope={profileScope} onRow={onProfileRow} /></DragArea>
        </ScrollView>
      )}
      {profileScope && profileList.moreBelow && <FadeGradient colors={[Theme.cardBg + '00', Theme.cardBg]} style={styles.listFade} pointerEvents="none" />}
      {!profileScope?.profile && (
        <View style={styles.headingRow}>
          <Text style={styles.sectionLabel} maxFontSizeMultiplier={CHROME_FONT_CAP}>Model</Text>
          {!!agentType && (
            <TouchableOpacity
              style={[styles.control, styles.headingControl]}
              onPress={toggleManage}
              accessibilityLabel={manage ? tActive('Done') : 'Arrange models'}
              accessibilityState={{ selected: manage }}
            >
              {/* The word, not a tick: a tick marks the chosen model in the rows below. */}
              {manage ? <Text style={styles.doneText} maxFontSizeMultiplier={CHROME_FONT_CAP}>{tActive('Done')}</Text> : <Feather name="edit-2" size={14} color={Theme.textDim} />}
            </TouchableOpacity>
          )}
        </View>
      )}
      <ScrollView {...list.scrollProps} style={styles.rows} showsVerticalScrollIndicator keyboardShouldPersistTaps="handled">
      <DragArea onLayout={list.onContent}>
      {profileScope?.profile && <ClaudeProfileModelSheetRows scope={profileScope} onDone={onClose} />}
      {!profileScope?.profile && models.map((m) => {
        const active = m.key === modelKey;
        const arranged = manage && !!agentType && m.key !== 'default';
        // The default row names the model pinned as the default, as the web's does.
        const label = m.key === 'default' && defaultKey ? nameOf(defaultKey) : m.label;
        const hint = m.key === 'default' && defaultKey ? 'Your default' : m.hint;
        // Arranging: a plain View, so each control is its own element for a screen reader
        // (a disabled touchable around them would read as one disabled thing). The name
        // sits above the five controls, which do not fit beside it at 44 points each.
        if (arranged) {
          const blocked = hideBlock(m.key);
          return (
            <View key={m.key} style={styles.arrangedRow} onLayout={list.onRow(m.key)}>
              <Text testID="model-label" style={[styles.modelLabel, active && styles.modelLabelActive]} maxFontSizeMultiplier={MODEL_FONT_CAP}>{label}</Text>
              <View style={styles.tools}>
                <Tool name="star" on={!!prefs.pref?.starred?.includes(m.key)} label="Star" onPress={() => prefs.star(m.key, !prefs.pref?.starred?.includes(m.key))} />
                <Tool name="eye-off" label={blocked ?? 'Hide'} disabled={!!blocked} onPress={() => { if (!blocked) prefs.hide(m.key, true); }} />
                <Tool name="bookmark" on={m.key === defaultKey} label="Make default" disabled={!m.cliAlias} onPress={() => setDefault(m.key === defaultKey ? null : m.key)} />
                <Tool name="arrow-up" label="Move up" disabled={!canStep(m.key, -1)} onPress={() => prefs.step(shown, m.key, -1)} />
                <Tool name="arrow-down" label="Move down" disabled={!canStep(m.key, 1)} onPress={() => prefs.step(shown, m.key, 1)} />
              </View>
            </View>
          );
        }
        return (
          <TouchableOpacity
            key={m.key}
            style={styles.modelRow}
            onLayout={list.onRow(m.key)}
            activeOpacity={0.6}
            onPress={() => { if (!active) pick({ model: m.key }); else onClose(); }}
          >
            <View style={{ flex: 1 }}>
              <Text testID="model-label" style={[styles.modelLabel, active && styles.modelLabelActive]} maxFontSizeMultiplier={MODEL_FONT_CAP}>{label}</Text>
              {!!hint && <Text style={styles.modelHint} maxFontSizeMultiplier={MODEL_FONT_CAP}>{hint}</Text>}
            </View>
            {m.key !== 'default' && prefs.pref?.starred?.includes(m.key) && <FontAwesome name="star" size={11} color={Theme.yellow} />}
            {m.key !== 'default' && m.key === defaultKey && <Feather name="bookmark" size={12} color={Theme.textDim} />}
            {active && <FontAwesome name="check" size={13} color={Theme.cyan} />}
          </TouchableOpacity>
        );
      })}
      {!profileScope?.profile && hidden.length > 0 && (
        <>
          <TouchableOpacity style={styles.hiddenToggle} onLayout={list.onRow(HIDDEN_ROW)} onPress={pressHidden} accessibilityState={{ expanded: hiddenOpen }}>
            <Feather name="eye-off" size={13} color={Theme.textMuted} />
            <Text style={styles.hiddenCount} maxFontSizeMultiplier={CHROME_FONT_CAP}>{hidden.length} hidden</Text>
          </TouchableOpacity>
          {hiddenOpen && hidden.map((m) => {
            const active = m.key === modelKey;
            const body = (
              <>
                <Text testID="model-label" style={[styles.modelLabel, active && styles.modelLabelActive]} maxFontSizeMultiplier={MODEL_FONT_CAP}>{m.label}</Text>
                {!!m.hint && !manage && <Text style={styles.modelHint} maxFontSizeMultiplier={MODEL_FONT_CAP}>{m.hint}</Text>}
              </>
            );
            // The row is a View with its name and Show side by side, so Show is its own element for a screen reader.
            return (
              <View key={m.key} style={styles.hiddenRow} onLayout={list.onRow(m.key)}>
                {manage ? <View style={{ flex: 1 }}>{body}</View> : (
                  <TouchableOpacity style={{ flex: 1 }} activeOpacity={0.6} onPress={() => { if (!active) pick({ model: m.key }); else onClose(); }}>
                    {body}
                  </TouchableOpacity>
                )}
                {!manage && active && <FontAwesome name="check" size={13} color={Theme.cyan} />}
                <Tool name="eye" label="Show" onPress={() => prefs.hide(m.key, false)} />
              </View>
            );
          })}
        </>
      )}
      </DragArea>
      </ScrollView>
      {/* Rows under the lower edge: the list fades into the sheet there. It takes no room (its margin cancels its height) and no touch, so Effort stays where it was and a drag still reaches the rows. */}
      {list.moreBelow && <FadeGradient colors={[Theme.cardBg + '00', Theme.cardBg]} style={styles.listFade} pointerEvents="none" />}
      {/* A rail whose only stop is "default" is no choice at all — opencode
          has no effort flag, so its launch rail is exactly that. */}
      {efforts.some((e) => e !== 'default') && (
        <>
          <View style={styles.divider} />
          <Text style={styles.sectionLabel} maxFontSizeMultiplier={CHROME_FONT_CAP}>Effort</Text>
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
                  <Text style={[styles.effortPillText, active && styles.effortPillTextActive]} maxFontSizeMultiplier={CHROME_FONT_CAP}>{level}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </>
      )}
      </View>
    </BottomSheet>
  );
}

/** What a scroll view in a BottomSheet holds. The sheet's shell is a Pressable, which takes a touch that starts on any plain view and keeps the list from scrolling; taken in here instead, the touch is the list's to drag. */
function DragArea({ onLayout, children }: { onLayout?: ComponentProps<typeof View>['onLayout']; children: ReactNode }) {
  return <View onStartShouldSetResponder={() => true} onLayout={onLayout}>{children}</View>;
}

/** One arrangement control on a model row: an icon the person taps. */
function Tool({ name, label, on = false, disabled = false, onPress }: { name: ComponentProps<typeof Feather>['name']; label: string; on?: boolean; disabled?: boolean; onPress: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} disabled={disabled} accessibilityLabel={label} accessibilityState={{ selected: on, disabled }} style={[styles.control, disabled && { opacity: 0.3 }]}>
      <Feather name={name} size={16} color={on ? Theme.yellow : Theme.textMuted} />
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  headingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: MODEL_CONTROL_SIZE,
  },
  content: {
    flexShrink: 1,
  },
  // The rows take what the fixed parts leave, and scroll in it.
  rows: {
    flexGrow: 1,
    flexShrink: 1,
  },
  // The fade over a list's lower edge: laid after its rows, pulled up over them by its own height.
  listFade: {
    height: LIST_FADE_HEIGHT,
    marginTop: -LIST_FADE_HEIGHT,
    flexShrink: 0,
  },
  // The profiles above them take their own height up to their share, so a long model list never squeezes them.
  profiles: {
    flexGrow: 0,
    flexShrink: 0,
  },
  // A control: a real 44 point square, so neighbours never share a hit area.
  control: {
    width: MODEL_CONTROL_SIZE,
    height: MODEL_CONTROL_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // The heading's own: its mark ends where the ticks under it end, and "Done" may be wider than the square.
  headingControl: {
    width: 'auto',
    minWidth: MODEL_CONTROL_SIZE,
    alignItems: 'flex-end',
  },
  doneText: {
    fontSize: 14,
    fontWeight: '600',
    color: Theme.cyan,
  },
  tools: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  arrangedRow: {
    paddingVertical: 4,
  },
  hiddenRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 2,
  },
  hiddenToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: MODEL_CONTROL_SIZE,
  },
  hiddenCount: {
    fontSize: 12,
    color: Theme.textMuted,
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
