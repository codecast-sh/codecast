// The pictures and videos of a markdown body: a paragraph of nothing but
// trusted media (MarkdownRenderer decides which) draws each one through here.
import { useState } from 'react';
import { Image as RNImage, StyleSheet, TouchableOpacity } from 'react-native';
import type { Image } from 'mdast';
import { closedPictureOf } from '@codecast/web/lib/closedPictures';
import { useClosedPicture } from '@codecast/web/hooks/useClosedPicture';
import { CoverModal } from '@/components/CoverModal';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { isTrustedVideoSrc } from '@/lib/convex';
import { serverImageSource } from '@/lib/serverSources';
import { ClosedPictureBox } from './ClosedPicture';
import { InlineVideo } from './InlineVideo';
import { OutsideMessage, useMessageLongPress } from './MessageLongPress';
import { RecordingMask } from './RecordingMask';

function captionFromAlt(alt: string): string | undefined {
  const t = alt.trim();
  return t && !/^(image|img)$/i.test(t) ? t : undefined;
}

/** One image or video from a trusted paragraph; a video plays in the cast player. */
export function MarkdownMedia({ img, tiled }: { img: Image; tiled?: boolean }) {
  const alt = img.alt ?? '';
  if (isTrustedVideoSrc(img.url)) return <InlineVideo src={img.url} caption={captionFromAlt(alt)} tiled={tiled} />;
  const closed = closedPictureOf(img.url);
  if (closed) return <ClosedMarkdownImage token={closed} alt={alt} tiled={tiled} />;
  return <MarkdownImage src={img.url} alt={alt} tiled={tiled} />;
}

/** A closed picture (`cast image --closed`): drawn for people of its workspace, a grey box for everyone else. */
function ClosedMarkdownImage({ token, alt, tiled }: { token: string; alt: string; tiled?: boolean }) {
  const { picture, retry } = useClosedPicture(token);
  if (picture.state === 'ready') return <MarkdownImage src={picture.url} alt={alt} tiled={tiled} closed />;
  return <ClosedPictureBox picture={picture} caption={captionFromAlt(alt)} onRetry={retry} style={tiled ? styles.imageTile : undefined} />;
}

function MarkdownImage({ src, alt, tiled, closed = false }: { src: string; alt: string; tiled?: boolean; closed?: boolean }) {
  const Theme = useTheme();
  const messageLongPress = useMessageLongPress();
  const [full, setFull] = useState(false);
  const [failed, setFailed] = useState(false);
  const caption = captionFromAlt(alt);
  if (failed) return null;
  return (
    <RecordingMask on={closed} style={tiled ? styles.imageTile : undefined}>
      <TouchableOpacity onPress={() => setFull(true)} onLongPress={messageLongPress ? () => messageLongPress() : undefined} activeOpacity={0.85}>
        <RNImage
          source={serverImageSource(src)}
          style={[styles.image, tiled && styles.imageTiled]}
          resizeMode="cover"
          accessibilityLabel={alt}
          onError={() => setFailed(true)}
        />
      </TouchableOpacity>
      {caption ? <RNText style={styles.imageCaption}>{caption}</RNText> : null}
      <OutsideMessage>
        <CoverModal visible={full} transparent animationType="fade" onRequestClose={() => setFull(false)}>
          <RecordingMask on={closed} window>
            <TouchableOpacity style={styles.imageModal} activeOpacity={1} onPress={() => setFull(false)}>
              <RNImage source={serverImageSource(src)} style={styles.imageFull} resizeMode="contain" />
            </TouchableOpacity>
          </RecordingMask>
        </CoverModal>
      </OutsideMessage>
    </RecordingMask>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  image: {
    width: '100%',
    height: 200,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    marginTop: 6,
    marginBottom: 2,
    backgroundColor: Theme.bgAlt,
  },
  imageTiled: {
    height: 120,
  },
  imageTile: {
    width: '48.5%',
  },
  imageCaption: {
    fontSize: 11,
    color: Theme.textMuted,
    marginBottom: 6,
  },
  imageModal: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.92)',
    justifyContent: 'center',
  },
  imageFull: {
    width: '100%',
    height: '85%',
  },
}));
