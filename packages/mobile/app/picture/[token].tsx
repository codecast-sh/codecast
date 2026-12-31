// A closed picture opened by its address (codecast.sh/i/<token>): the picture
// for people of its workspace, the same grey box as in a message for others.
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView, Image as RNImage } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useClosedPicture } from '@codecast/web/hooks/useClosedPicture';
import { ClosedPictureBox } from '@/components/ClosedPicture';
import { ImageGallery } from '@/components/ImageGallery';
import { RecordingMask } from '@/components/RecordingMask';
import { themedStyles, useTheme } from '@/constants/Theme';

const same = (uri: string) => uri;

export default function ClosedPictureScreen() {
  useTheme();
  const { token } = useLocalSearchParams<{ token: string }>();
  const { picture, retry } = useClosedPicture(token || null);
  const [zoomed, setZoomed] = useState(false);
  if (picture.state !== 'ready') return <RNView style={styles.screen}><ClosedPictureBox picture={picture} onRetry={retry} /></RNView>;
  return (
    <RNView style={styles.screen}>
      <RecordingMask style={styles.fill}>
        <TouchableOpacity style={styles.fill} activeOpacity={0.9} onPress={() => setZoomed(true)} accessibilityLabel="Zoom">
          <RNImage source={{ uri: picture.url }} style={styles.fill} resizeMode="contain" />
        </TouchableOpacity>
      </RecordingMask>
      <ImageGallery items={[picture.url]} useSrc={same} initialIndex={0} visible={zoomed} unrecorded onClose={() => setZoomed(false)} />
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  screen: { flex: 1, justifyContent: 'center', padding: 12, backgroundColor: Theme.bg },
  fill: { flex: 1 },
}));
