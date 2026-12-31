import { useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  Animated, Easing, Keyboard, Modal, PanResponder, Platform, Pressable, ScrollView, StyleSheet,
  View, useWindowDimensions,
} from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { useReadAloudCover } from '@/lib/readAloud/cover';
import { snoozeAt, snoozeAtLabel, snoozeDay } from '@codecast/shared/contracts/snooze';
import { monthCells, SNOOZE_TIMES } from '@/lib/snoozePick';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text, TextInput } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { optionalNative } from '@/lib/optionalNative';
import { closePopup, orderedButtons, outsideTap, popupKeepsVoice, shownPopup, usePopups, type AlertButton, type Popup } from '@/lib/popups';

// A popup is drawn in its own window above everything, a modal screen or an
// open sheet included, the way a system alert is. On iOS that window is the
// screens module's overlay; a binary without it draws over the app's root. On
// Android every Modal is a dialog window stacked over the root, so a popup drawn
// on the root opened behind an open sheet (the new session sheet's photo menu
// never showed, and each tap queued another): there the popup is a Modal of its
// own, opened after the sheet and so above it.
const FullWindowOverlay: ComponentType<{ children: ReactNode }> | null = Platform.OS === 'ios'
  ? optionalNative('RNSModule', () => require('react-native-screens').FullWindowOverlay)
  : null;

/** Mounted once at the root: the popup at the head of lib/popups' queue. */
export function PopupHost() {
  const head = usePopups(shownPopup);
  if (!head) return null;
  const body = <PopupView key={head.id} popup={head} />;
  return FullWindowOverlay ? <FullWindowOverlay>{body}</FullWindowOverlay> : body;
}

function PopupView({ popup }: { popup: Popup & { id: number } }) {
  const shown = useRef(new Animated.Value(0)).current;
  const drag = useRef(new Animated.Value(0)).current;
  const leaving = useRef(false);
  const sheet = popup.kind === 'sheet';
  // A popup takes every press, so the Stop pill under it is out of reach: the voice ends, except under the menu that holds its Stop.
  useReadAloudCover(!popupKeepsVoice(popup));

  useEffect(() => {
    // The overlay lives in the app's window and the iOS keyboard in a higher
    // one, so a sheet sliding up from the bottom would land behind the keyboard.
    if (sheet) Keyboard.dismiss();
    if (popup.kind === 'alert' && popup.buttons.some((b) => b.style === 'destructive')) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    }
    Animated.timing(shown, {
      toValue: 1,
      duration: sheet ? 260 : 200,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one animation per popup
  }, []);

  /** Animate out, then take it down and run `then`. */
  const leave = (then?: () => void) => {
    if (leaving.current) return;
    leaving.current = true;
    Animated.timing(shown, { toValue: 0, duration: 160, easing: Easing.in(Easing.cubic), useNativeDriver: true })
      .start(() => closePopup(popup.id, then));
  };

  const tapOutside = () => {
    const t = outsideTap(popup);
    if (t.close) leave(t.run);
  };

  const pan = useRef(PanResponder.create({
    onMoveShouldSetPanResponder: (_e, g) => g.dy > 8 && Math.abs(g.dy) > Math.abs(g.dx),
    onPanResponderMove: (_e, g) => drag.setValue(Math.max(0, g.dy)),
    onPanResponderRelease: (_e, g) => {
      if (g.dy > 80 || g.vy > 1) tapOutside();
      else Animated.spring(drag, { toValue: 0, useNativeDriver: true, bounciness: 4 }).start();
    },
  })).current;

  const view = (
    <View style={StyleSheet.absoluteFill}>
      <Animated.View style={[StyleSheet.absoluteFill, styles.backdrop, { opacity: shown }]}>
        <Pressable style={StyleSheet.absoluteFill} onPress={tapOutside} accessibilityLabel="Close" />
      </Animated.View>
      {popup.kind === 'sheet' ? (
        <View style={styles.sheetSlot} pointerEvents="box-none">
          <Animated.View
            {...pan.panHandlers}
            style={{
              transform: [
                { translateY: Animated.add(shown.interpolate({ inputRange: [0, 1], outputRange: [420, 0] }), drag) },
              ],
            }}
          >
            <SheetBody popup={popup} leave={leave} />
          </Animated.View>
        </View>
      ) : (
        <KeyboardAvoidingView
          style={styles.dialogSlot}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          pointerEvents="box-none"
        >
          <Animated.View
            style={{
              opacity: shown,
              transform: [{ scale: shown.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) }],
            }}
          >
            {popup.kind === 'alert'
              ? <DialogBody title={popup.title} message={popup.message} buttons={popup.buttons} leave={leave} />
              : popup.kind === 'date'
                ? <DateBody popup={popup} leave={leave} />
                : <PromptBody popup={popup} leave={leave} />}
          </Animated.View>
        </KeyboardAvoidingView>
      )}
    </View>
  );
  if (Platform.OS !== 'android') return view;
  // The dialog window takes the back button, so it reaches the popup here.
  return (
    <Modal visible transparent animationType="none" statusBarTranslucent navigationBarTranslucent onRequestClose={tapOutside}>
      {view}
    </Modal>
  );
}

function SheetBody({ popup, leave }: { popup: Extract<Popup, { kind: 'sheet' }>; leave: (then?: () => void) => void }) {
  const Theme = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const { redraw, subscribe } = popup;
  // The app lock takes the sheet down and mounts it again, so it opens on the rows as they are now.
  const [items, setItems] = useState(() => redraw?.() ?? popup.items);
  // Held only while the sheet is up: a sheet that follows its rows asks to be told when they change.
  useEffect(() => (redraw && subscribe ? subscribe(() => setItems(redraw())) : undefined), [redraw, subscribe]);
  const indented = items.some((it) => it.icon || it.mark);
  return (
    <View style={[styles.sheetWrap, { paddingBottom: Math.max(insets.bottom, Spacing.md) }]}>
      <View style={styles.card}>
        <View style={styles.grabber} />
        {popup.title ? <Text style={styles.sheetTitle} numberOfLines={2}>{popup.title}</Text> : null}
        <Animated.ScrollView style={{ maxHeight: height * 0.6 }} bounces={false}>
          {items.map((item, i) => (
            <View key={redraw ? i : `${i}:${item.label}`}>
            {/* Dividers start where the words do, as the app's lists draw them. */}
            {i > 0 ? <View style={[styles.rule, indented && styles.ruleAfterIcon]} /> : null}
            <Pressable
              onPress={() => {
                Haptics.selectionAsync().catch(() => {});
                if (!redraw) return leave(item.onPress);
                item.onPress();
                setItems(redraw());
              }}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              accessibilityRole="button"
              accessibilityState={{ selected: !!item.selected }}
              // Left to itself the row reads its icon's character, or a pick's silent mark, before the words.
              accessibilityLabel={!redraw && item.detail ? `${item.label}, ${item.detail}` : item.label}
            >
              {item.icon ? (
                <Feather name={item.icon} size={18} color={item.destructive ? Theme.red : item.selected ? Theme.cyan : Theme.textMuted} style={styles.rowIcon} />
              ) : indented && redraw ? <View style={styles.rowMark}>{item.mark}</View> : null}
              <View style={styles.rowWords}>
                <Text
                  style={[styles.rowLabel, item.destructive && { color: Theme.red }, item.selected && styles.rowSelected]}
                  // A pick's count must survive large text; a menu's action stays on its line.
                  numberOfLines={redraw ? 2 : 1}
                >
                  {item.label}
                </Text>
                {/* Three lines: a Close's detail names what it keeps and what brings it back (sessionVerbs). */}
                {item.detail ? <Text style={styles.rowDetail} numberOfLines={3}>{item.detail}</Text> : null}
              </View>
              {item.selected ? <Feather name="check" size={16} color={Theme.cyan} /> : null}
            </Pressable>
            </View>
          ))}
        </Animated.ScrollView>
      </View>
      <Pressable
        onPress={() => leave(popup.onCancel)}
        style={({ pressed }) => [styles.card, styles.cancel, pressed && styles.pressed]}
        accessibilityRole="button"
      >
        <Text style={styles.cancelLabel}>{redraw ? 'Done' : 'Cancel'}</Text>
      </Pressable>
    </View>
  );
}

function DialogBody({ title, message, buttons, leave, children, disabled }: {
  title: string;
  message?: string;
  buttons: AlertButton[];
  leave: (then?: () => void) => void;
  children?: ReactNode;
  /** Which buttons cannot be pressed yet (a prompt's confirm with nothing typed). */
  disabled?: (b: AlertButton) => boolean;
}) {
  const { width } = useWindowDimensions();
  const ordered = orderedButtons(buttons);
  // Two buttons sit side by side; more, or long labels, stack.
  const across = ordered.length <= 2 && ordered.every((b) => b.text.length <= 14);
  const strongest = ordered[ordered.length - 1];
  return (
    <View style={[styles.card, styles.dialog, { width: Math.min(340, width - 48) }]} accessibilityViewIsModal>
      <Text style={styles.dialogTitle}>{title}</Text>
      {message ? <Text style={styles.dialogMessage}>{message}</Text> : null}
      {children}
      <View style={[styles.buttons, across ? styles.buttonsAcross : styles.buttonsStacked]}>
        {(across ? ordered : [...ordered].reverse()).map((b, i) => {
          const off = disabled?.(b) ?? false;
          const tone = b.style === 'destructive' ? 'danger' : b.style === 'cancel' || (b !== strongest) ? 'plain' : 'primary';
          return (
            <Pressable
              key={`${i}:${b.text}`}
              disabled={off}
              onPress={() => leave(b.onPress)}
              style={({ pressed }) => [
                styles.button,
                across && styles.buttonAcross,
                tone === 'primary' && styles.buttonPrimary,
                tone === 'danger' && styles.buttonDanger,
                tone === 'plain' && styles.buttonPlain,
                (pressed || off) && styles.pressed,
              ]}
              accessibilityRole="button"
            >
              <Text
                style={[
                  styles.buttonLabel,
                  tone === 'primary' && styles.buttonLabelPrimary,
                  tone === 'danger' && styles.buttonLabelDanger,
                ]}
                numberOfLines={1}
              >
                {b.text}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function PromptBody({ popup, leave }: { popup: Extract<Popup, { kind: 'prompt' }>; leave: (then?: () => void) => void }) {
  const Theme = useTheme();
  const [text, setText] = useState(popup.defaultValue ?? '');
  const ready = popup.optional || (popup.accepts ? popup.accepts(text) : text.trim().length > 0);
  const confirm: AlertButton = {
    text: popup.confirm,
    style: popup.destructive ? 'destructive' : 'default',
    onPress: () => popup.onSubmit(text),
  };
  return (
    <DialogBody
      title={popup.title}
      message={popup.message}
      buttons={[{ text: 'Cancel', style: 'cancel' }, confirm]}
      leave={leave}
      disabled={(b) => b === confirm && !ready}
    >
      <TextInput
        value={text}
        onChangeText={setText}
        placeholder={popup.placeholder}
        placeholderTextColor={Theme.textMuted0}
        // One that may be left empty is read first: the keyboard waits for a press.
        autoFocus={!popup.optional}
        autoCorrect={false}
        autoCapitalize={popup.input === 'capitals' ? 'characters' : popup.input === 'email' ? 'none' : 'sentences'}
        keyboardType={popup.input === 'email' ? 'email-address' : 'default'}
        returnKeyType="done"
        // Return sends what is typed. Where words are only a reason that may be left out, or the act ends something, it
        // puts the keyboard away and the button is what acts.
        onSubmitEditing={() => { if (ready && !popup.optional && !popup.destructive) leave(confirm.onPress); }}
        style={styles.field}
      />
    </DialogBody>
  );
}

const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

/** A month calendar (no day before today) and a row of time chips; No time wakes at 9 AM. Its button names the wake time it sets. */
function DateBody({ popup, leave }: { popup: Extract<Popup, { kind: 'date' }>; leave: (then?: () => void) => void }) {
  const Theme = useTheme();
  const [now] = useState(() => Date.now());
  const today = snoozeDay(now);
  const [month, setMonth] = useState(() => { const d = new Date(now); return { y: d.getFullYear(), m: d.getMonth() }; });
  const [day, setDay] = useState<string | null>(null);
  const [time, setTime] = useState<string | null>(null);
  const at = day ? snoozeAt(day, time) : null;
  const until = at != null && at > Date.now() ? at : null;
  const dayOf = (d: number) => `${month.y}-${String(month.m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const shift = (by: number) => setMonth(({ y, m }) => { const d = new Date(y, m + by, 1); return { y: d.getFullYear(), m: d.getMonth() }; });
  const atFirstMonth = dayOf(1) <= today;
  const confirm: AlertButton = { text: until ? `Snooze until ${snoozeAtLabel(until, now)}` : at != null ? 'That time has passed' : 'Pick a day', onPress: () => { if (until) popup.onPick(until); } };
  const chip = (key: string, label: string, value: string | null) => {
    const on = time === value;
    return (
      <Pressable key={key} onPress={() => setTime(value)} style={({ pressed }) => [styles.chip, on && { backgroundColor: Theme.text, borderColor: Theme.text }, pressed && styles.pressed]} accessibilityRole="button" accessibilityState={{ selected: on }}>
        <Text style={[styles.chipLabel, on && { color: Theme.bg }]}>{label}</Text>
      </Pressable>
    );
  };
  return (
    <DialogBody title={popup.title} buttons={[{ text: 'Cancel', style: 'cancel' }, confirm]} leave={leave} disabled={(b) => b === confirm && !until}>
      <View style={styles.monthRow}>
        <Pressable onPress={() => shift(-1)} disabled={atFirstMonth} hitSlop={8} style={[styles.monthArrow, atFirstMonth && { opacity: 0.25 }]} accessibilityLabel="Previous month">
          <Feather name="chevron-left" size={20} color={Theme.text} />
        </Pressable>
        <Text style={styles.monthLabel}>{new Date(month.y, month.m, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}</Text>
        <Pressable onPress={() => shift(1)} hitSlop={8} style={styles.monthArrow} accessibilityLabel="Next month">
          <Feather name="chevron-right" size={20} color={Theme.text} />
        </Pressable>
      </View>
      <View style={styles.grid}>
        {WEEKDAYS.map((w, i) => <Text key={`w${i}`} style={styles.weekday}>{w}</Text>)}
        {monthCells(month.y, month.m).map((d, i) => {
          if (d == null) return <View key={`c${i}`} style={styles.cell} />;
          const value = dayOf(d);
          const past = value < today;
          const on = value === day;
          return (
            <Pressable key={`c${i}`} disabled={past} onPress={() => setDay(value)} style={[styles.cell, past && { opacity: 0.3 }]} accessibilityRole="button" accessibilityState={{ selected: on, disabled: past }} accessibilityLabel={value}>
              <View style={[styles.dayDot, on && { backgroundColor: Theme.text }, value === today && !on && { borderWidth: 1, borderColor: Theme.border }]}>
                <Text style={[styles.dayLabel, on &&{ color: Theme.bg, fontWeight: '700' }]}>{d}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chips} contentContainerStyle={styles.chipsRow}>
        {chip('none', 'No time', null)}
        {SNOOZE_TIMES.map((t) => chip(t.value, t.label, t.value))}
      </ScrollView>
    </DialogBody>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  monthRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: Spacing.md },
  monthArrow: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  monthLabel: { fontSize: 15, fontWeight: '600', color: Theme.text },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  weekday: { width: `${100 / 7}%`, textAlign: 'center', fontSize: 12, color: Theme.textMuted, paddingVertical: 4 },
  cell: { width: `${100 / 7}%`, height: 44, alignItems: 'center', justifyContent: 'center' },
  dayDot: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  dayLabel: { fontSize: 15, color: Theme.text },
  chips: { marginTop: Spacing.md, flexGrow: 0 },
  chipsRow: { gap: Spacing.sm },
  chip: { height: 36, paddingHorizontal: Spacing.md, borderRadius: 18, alignItems: 'center', justifyContent: 'center', backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  chipLabel: { fontSize: 14, color: Theme.text },
  backdrop: { backgroundColor: 'rgba(0, 0, 0, 0.42)' },
  sheetSlot: { flex: 1, justifyContent: 'flex-end' },
  dialogSlot: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  card: {
    backgroundColor: Theme.cardBg,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    overflow: 'hidden',
  },
  sheetWrap: { paddingHorizontal: Spacing.sm + 2, gap: Spacing.sm },
  grabber: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: Theme.border,
    opacity: 0.6,
    marginTop: 8,
    marginBottom: 4,
  },
  sheetTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: Theme.textMuted,
    textAlign: 'center',
    paddingHorizontal: Spacing.xl,
    paddingTop: 6,
    paddingBottom: 12,
  },
  row: {
    minHeight: 54,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingHorizontal: Spacing.xl,
  },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: Theme.borderLight, marginLeft: Spacing.xl },
  // Past the icon column (22) and the gap (12).
  ruleAfterIcon: { marginLeft: Spacing.xl + 22 + Spacing.md },
  rowIcon: { width: 22, textAlign: 'center' },
  rowMark: { width: 22, alignItems: 'center' },
  rowWords: { flex: 1, paddingVertical: 8 },
  rowLabel: { fontSize: 16, fontWeight: '500', color: Theme.text },
  rowDetail: { fontSize: 13, color: Theme.textMuted, marginTop: 2 },
  rowSelected: { color: Theme.cyan, fontWeight: '600' },
  pressed: { opacity: 0.55 },
  cancel: { minHeight: 56, alignItems: 'center', justifyContent: 'center' },
  cancelLabel: { fontSize: 16, fontWeight: '700', color: Theme.text },
  dialog: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.xl,
    paddingBottom: Spacing.lg,
    overflow: 'visible',
    shadowColor: '#000',
    shadowOpacity: 0.22,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 12,
  },
  dialogTitle: { fontSize: 17, fontWeight: '700', color: Theme.text },
  dialogMessage: { fontSize: 14, lineHeight: 20, color: Theme.textMuted, marginTop: Spacing.sm },
  field: {
    marginTop: Spacing.lg,
    height: 44,
    borderRadius: 10,
    paddingHorizontal: Spacing.md,
    fontSize: 15,
    color: Theme.text,
    backgroundColor: Theme.bgAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
  },
  buttons: { marginTop: Spacing.xl, gap: Spacing.sm },
  buttonsAcross: { flexDirection: 'row' },
  buttonsStacked: { flexDirection: 'column' },
  button: { height: 44, borderRadius: 11, alignItems: 'center', justifyContent: 'center', paddingHorizontal: Spacing.md },
  buttonAcross: { flex: 1 },
  buttonPrimary: { backgroundColor: Theme.text },
  buttonDanger: { backgroundColor: Theme.red },
  buttonPlain: { backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  buttonLabel: { fontSize: 15, fontWeight: '600', color: Theme.text },
  buttonLabelPrimary: { color: Theme.bg },
  buttonLabelDanger: { color: '#fff' },
}));
