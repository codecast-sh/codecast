// What a turn carries besides text, drawn as a strip of tiles over the
// composer (MessageComposer) and over the hosted assistant's first box.
import type { ReactNode } from 'react';
import { ActivityIndicator, Image, ScrollView, StyleSheet, TouchableOpacity, View as RNView, type StyleProp, type ViewStyle } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { formatCallTime } from '@codecast/shared/contracts';
import type { useComposerImages } from '@/components/session/MessageComposer';

/** One attachment with its remove button, dimmed under a spinner while it goes up. */
function Tile({ style, label, removeLabel, onRemove, uploading, children }: {
  style?: StyleProp<ViewStyle>;
  label?: string;
  removeLabel: string;
  onRemove: () => void;
  uploading?: boolean;
  children: ReactNode;
}) {
  return (
    <RNView style={[styles.imagePreview, style]} accessibilityLabel={label}>
      {children}
      {uploading && (
        <RNView style={styles.imageUploadingOverlay}>
          <ActivityIndicator size="small" color="#fff" />
        </RNView>
      )}
      <TouchableOpacity style={styles.removeImageButton} onPress={onRemove} activeOpacity={0.7} hitSlop={10} accessibilityRole="button" accessibilityLabel={removeLabel}>
        <Feather name="x" size={12} color="#fff" />
      </TouchableOpacity>
    </RNView>
  );
}

/** The recording, the images, the files, and a tile for each pick the phone is
 *  still getting ready. `onView` opens an image, by its place in the strip. */
export function AttachmentStrip({ images, onView }: { images: ReturnType<typeof useComposerImages>; onView?: (index: number) => void }) {
  const Theme = useTheme();
  const rec = images.recording;
  if (!images.selectedImages.length && !rec && !images.files.length && !images.preparing.length) return null;
  // 'always', as every strip in the composer: a tap here never puts the
  // keyboard away, even on a preview between its remove buttons.
  return (
    <ScrollView horizontal style={styles.imagePreviewContainer} showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="always">
      {rec && (
        <Tile style={styles.recordingTile} label={`Screen recording, ${formatCallTime(rec.durationMs)}`} uploading={!rec.uploaded} removeLabel="Remove recording" onRemove={images.removeRecording}>
          <Feather name="video" size={18} color={Theme.text} />
          <RNText style={styles.recordingTileTime}>{formatCallTime(rec.durationMs)}</RNText>
        </Tile>
      )}
      {images.selectedImages.map((img, index) => (
        <Tile key={img.uri} uploading={img.uploading} removeLabel="Remove image" onRemove={() => images.removeImage(img.uri)}>
          <TouchableOpacity activeOpacity={0.8} onPress={onView && (() => onView(index))} disabled={!onView} accessibilityRole="imagebutton" accessibilityLabel="View image">
            <Image source={{ uri: img.uri }} style={styles.previewImage} />
          </TouchableOpacity>
        </Tile>
      ))}
      {images.files.map((file) => (
        <Tile key={file.uri} style={[styles.recordingTile, styles.fileTile]} label={`File ${file.name}`} uploading={!file.storageId} removeLabel={`Remove ${file.name}`} onRemove={() => images.removeFile(file.uri)}>
          <Feather name="file" size={18} color={Theme.text} />
          <RNText style={styles.fileTileName} numberOfLines={2} ellipsizeMode="middle">{file.name}</RNText>
        </Tile>
      ))}
      {images.preparing.map((id) => (
        <Tile key={`preparing-${id}`} style={styles.recordingTile} label="Preparing attachment" removeLabel="Cancel attachment" onRemove={() => images.cancelPreparing(id)}>
          <ActivityIndicator size="small" color={Theme.textMuted} />
        </Tile>
      ))}
    </ScrollView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  imagePreviewContainer: {
    paddingHorizontal: 12,
    paddingTop: 10,
    maxHeight: 120,
    flexGrow: 0,
  },
  imagePreview: {
    position: 'relative',
    marginRight: 8,
  },
  previewImage: {
    width: 80,
    height: 80,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  recordingTile: {
    width: 80,
    height: 80,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    gap: 4,
  },
  fileTile: {
    width: 104,
    paddingHorizontal: 8,
  },
  fileTileName: {
    fontSize: 11,
    color: Theme.textDim,
    textAlign: 'center' as const,
  },
  recordingTileTime: {
    fontSize: 11,
    color: Theme.textDim,
    fontVariant: ['tabular-nums'],
  },
  imageUploadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.5)',
    borderRadius: 10,
    justifyContent: 'center' as const,
    alignItems: 'center' as const,
  },
  removeImageButton: {
    position: 'absolute',
    top: 5,
    right: 5,
    width: 20,
    height: 20,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
  },
}));
