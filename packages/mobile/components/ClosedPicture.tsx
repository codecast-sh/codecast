// What the phone draws where a closed picture (`cast image --closed`) would be
// for someone outside its workspace, while it loads, and when it fails. The web
// twin is packages/web/components/ClosedPicture.tsx.
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView, type StyleProp, type ViewStyle } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useRouter } from 'expo-router';
import type { ClosedPicture } from '@codecast/web/lib/closedPictures';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';

export function ClosedPictureBox({ picture, caption, onRetry, style }: { picture: ClosedPicture; caption?: string; onRetry?: () => void; style?: StyleProp<ViewStyle> }) {
  const Theme = useTheme();
  const router = useRouter();
  const act = picture.state === 'signed-out'
    ? { label: 'Sign in', press: () => router.push('/auth/login') }
    : picture.state === 'failed' && onRetry ? { label: 'Try again', press: onRetry } : null;
  return (
    <RNView style={style}>
      <RNView style={styles.box}>
        {picture.state === 'loading' ? <ActivityIndicator size="small" color={Theme.textDim} /> : (
          <>
            <FontAwesome name="lock" size={16} color={Theme.textDim} />
            <RNText style={styles.words}>
              {picture.state === 'failed' ? 'This picture could not be loaded' : 'This picture is only for people in its workspace'}
            </RNText>
            {act ? (
              <TouchableOpacity onPress={act.press} hitSlop={10} accessibilityRole="button">
                <RNText style={styles.action}>{act.label}</RNText>
              </TouchableOpacity>
            ) : null}
          </>
        )}
      </RNView>
      {caption ? <RNText style={styles.caption}>{caption}</RNText> : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  box: {
    minHeight: 110,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    padding: 14,
    marginTop: 6,
    marginBottom: 2,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
  },
  words: { fontSize: 12, color: Theme.textMuted, textAlign: 'center' },
  action: { fontSize: 12, color: Theme.accent },
  caption: { fontSize: 11, color: Theme.textMuted, marginBottom: 6 },
}));
