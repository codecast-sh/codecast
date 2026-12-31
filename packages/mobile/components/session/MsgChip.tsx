// The chip that jumps to the message a line rests on: the `msg N` Ask this
// session draws in its answers, and (next) the recap tile's bullets. The
// phone's twin of web/components/conversation/MsgChip. Whoever draws chips
// wraps them in a MsgJumpProvider that says where a tap goes; the transcript
// screen's jumpToMessage is that one place, so every surface scrolls the same
// way (lib/scrollToMessage). Outside a provider the chip is plain text, so a
// stray `#ask-cite-` link in someone's message never draws a dead control.
import { createContext, useContext, type ReactNode } from 'react';
import { StyleSheet } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';

const MsgJumpContext = createContext<((messageId: string) => void) | null>(null);

export function MsgJumpProvider({ onJump, children }: { onJump: (messageId: string) => void; children: ReactNode }) {
  return <MsgJumpContext.Provider value={onJump}>{children}</MsgJumpContext.Provider>;
}

export function MsgChip({ messageId, children }: { messageId: string; children: ReactNode }) {
  useTheme();
  const onJump = useContext(MsgJumpContext);
  if (!onJump) return <Text>{children}</Text>;
  return (
    <Text
      style={styles.chip}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        onJump(messageId);
      }}
      accessibilityRole="link"
      accessibilityLabel={`Jump to ${typeof children === 'string' ? children : 'message'}`}
      testID="msg-chip"
    >
      {` ${children} `}
    </Text>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  chip: {
    color: Theme.cyan,
    backgroundColor: Theme.cyan + '1a',
    fontSize: 12,
  },
}));
