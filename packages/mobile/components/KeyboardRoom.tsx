// A screen's body that keeps its foot (a reply bar) above the keyboard under a native header. KeyboardAvoidingView must
// be told how far down the screen it starts, and that is measured, since the header's height differs by phone and iOS
// version. Android pads by the event-driven inset instead (hooks/useAndroidImeInset says why).
import { useRef, useState, type ReactNode } from 'react';
import { Platform, View as RNView, type StyleProp, type ViewStyle } from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { useAndroidImeInset } from '@/hooks/useAndroidImeInset';

export function KeyboardRoom({ style, children }: { style?: StyleProp<ViewStyle>; children: ReactNode }) {
  const box = useRef<RNView>(null);
  const [top, setTop] = useState(0);
  const inset = useAndroidImeInset();
  const measure = () => box.current?.measureInWindow?.((_x, y) => setTop(Math.max(0, Math.round(y || 0))));
  return (
    <RNView ref={box} style={style} onLayout={measure}>
      <KeyboardAvoidingView style={[{ flex: 1 }, inset > 0 && { paddingBottom: inset }]} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={top}>
        {children}
      </KeyboardAvoidingView>
    </RNView>
  );
}
