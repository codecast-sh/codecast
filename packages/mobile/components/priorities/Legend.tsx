// What the priorities' icons mean, behind a quiet ⓘ in the Priorities
// header (web lists the same marks in its shared icon legend): a priority's
// items, each drawn with the phone's own mark: the session states, the task
// states and the plan.
import { useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { SESSION_STATUS } from '@codecast/web/lib/sessionStatus';
import { BottomSheet } from '@/components/BottomSheet';
import { STATUS_CONFIG } from '@/components/TaskItem';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';

const TASK_STATES = ['backlog', 'open', 'in_progress', 'in_review', 'done', 'dropped'] as const;
/** The marks a session item draws: its inbox's. */
const SESSION_STATES = ['needs_you', 'error', 'working', 'starting', 'shipping', 'dormant', 'idle', 'stashed', 'done', 'killed'] as const;

function Row({ icon, word }: { icon: ReactNode; word: string }) {
  return (
    <RNView style={styles.row} testID={`priorities-legend-${word}`}>
      <RNView style={styles.icon}>{icon}</RNView>
      <RNText style={styles.word}>{word}</RNText>
    </RNView>
  );
}

const Head = ({ children }: { children: string }) => <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.head}>{children.toUpperCase()}</RNText>;

const TRIGGER_SLOP = { top: 7, bottom: 7, left: 6, right: 6 };

/** The ⓘ in the screen's header, a 44pt press, and the sheet it opens. */
export function Legend() {
  const Theme = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <>
      <TouchableOpacity onPress={() => setOpen(true)} style={styles.trigger} hitSlop={TRIGGER_SLOP} activeOpacity={0.7} accessibilityRole="button" accessibilityLabel="What the icons mean" testID="priorities-legend">
        <Feather name="info" size={16} color={Theme.textMuted} />
      </TouchableOpacity>
      <BottomSheet visible={open} onClose={() => setOpen(false)}>
        <RNText style={styles.title}>What the icons mean</RNText>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.body}>
          <RNView style={styles.columns}>
            <RNView style={styles.column}>
              <Head>Sessions</Head>
              {SESSION_STATES.map((k) => <Row key={k} icon={<SessionStatusMark status={k} size={13} />} word={SESSION_STATUS[k].word} />)}
            </RNView>
            <RNView style={styles.column}>
              <Head>Tasks</Head>
              {TASK_STATES.map((k) => {
                return <Row key={k} icon={<TaskStatusMark status={k} size={14} />} word={STATUS_CONFIG[k].label} />;
              })}
            </RNView>
          </RNView>
          <Head>Other</Head>
          <Row icon={<Feather name="map" size={14} color={Theme.violet} />} word="Plan" />
        </ScrollView>
      </BottomSheet>
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // A header icon's box (components/nav/ScreenHeader), its press reaching 44pt.
  trigger: { width: 32, height: 30, marginRight: -6, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 16, fontWeight: '600', color: Theme.text, paddingHorizontal: 20, paddingTop: 4, paddingBottom: 8 },
  scroll: { maxHeight: 620 },
  body: { paddingHorizontal: 20, paddingBottom: 8 },
  columns: { flexDirection: 'row', gap: 16 },
  column: { flex: 1, minWidth: 0 },
  head: { marginTop: 12, marginBottom: 4, fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 32 },
  icon: { width: 28, alignItems: 'center' },
  word: { flexShrink: 1, fontSize: 13.5, color: Theme.text },
}));
