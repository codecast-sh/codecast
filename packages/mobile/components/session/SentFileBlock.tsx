// The card a file gets on the phone when an agent sends one.
//
// Same delivery as the web (the daemon uploads the bytes and stamps the tool
// call — see the CLI's userFiles.ts), rendered for a thumb: the name, what it
// is, and one tap that opens it. A document, sheet, slide deck, csv, text or
// picture opens in the phone's own viewer (Quick Look, drawn on the device,
// with its share sheet for saving) and closing it leaves the conversation where
// it was. Anything else, and a binary built before the viewer, opens in the
// in-app browser as it always did (lib/fileViewer holds the rules).

import { useEffect, useId, useRef, useState } from 'react';
import { ActivityIndicator, View as RNView, TouchableOpacity, Image } from 'react-native';
import { router } from 'expo-router';
import { Text as RNText } from '@/components/Themed';
import { useStorageImageUrl } from '@codecast/web/hooks/useStorageImageUrl';
import Feather from '@expo/vector-icons/Feather';
import { fileKind, formatFileSize, fileTypeLabel, type FileKind, type SentFileData } from '@codecast/shared/files';
import { Theme } from '@/constants/Theme';
import { openLink } from '@/lib/links';
import { serverImageSource } from '@/lib/serverSources';
import { ImageViewer } from '@/components/chat/ImageViewer';
import { OPEN_IN_BROWSER_ACTION, cardActions, failureText, runTapRoute, tapRoute, type CardState } from '@/lib/fileViewer';
import { fileViewerAvailable, sharedFileViewer } from '@/lib/fileViewerConfig';
import { isAppLockOn } from '@/lib/biometricSetting';

export type { SentFileData };

const KIND_COLOR: Record<FileKind, string> = {
  image: Theme.magenta,
  pdf: Theme.red,
  video: Theme.violet,
  audio: Theme.violet,
  text: Theme.cyan,
  sheet: Theme.green,
  doc: Theme.blue,
  archive: Theme.yellow,
  binary: Theme.textMuted,
};

const ERROR_TEXT: Record<string, string> = {
  too_large: 'too large to attach',
  missing: 'the file was gone when this synced',
  upload_failed: 'the upload did not go through',
  unreadable: 'the file could not be read',
};

function FileCard({ file }: { file: SentFileData }) {
  // The shared storage URL cache (same as web's file card): resolved once,
  // held across remounts, batched with every other id on screen.
  const url = useStorageImageUrl(file.storage_id);
  const kind = fileKind(file.media_type, file.name);
  const color = KIND_COLOR[kind];
  const label = fileTypeLabel(file.name, file.media_type);
  const meta = [label, file.size ? formatFileSize(file.size) : ''].filter(Boolean).join(' · ');
  const undelivered = !!file.error;

  const key = useId();
  const mounted = useRef(true);
  const [state, setState] = useState<CardState>({ kind: 'idle' });
  const [pictureUrl, setPictureUrl] = useState<string | null>(null);
  // The gallery is a screen with hooks of its own: a card that was never a picture opened has none.
  const [galleryUsed, setGalleryUsed] = useState(false);
  const loading = state.kind === 'loading';
  const failed = state.kind === 'failed';
  // Closing the screen (or scrolling the card away) while it downloads stops it.
  useEffect(() => {
    mounted.current = true;
    const viewer = sharedFileViewer();
    return () => {
      mounted.current = false;
      viewer.cancel(key);
    };
  }, [key]);

  // `timestamp`: when the finger lifted (the press event's). JS may handle the press late.
  const press = (timestamp?: number) => {
    if (!url) return;
    const sent = { name: file.name, mediaType: file.media_type, size: file.size, url };
    const route = tapRoute(sent, state, fileViewerAvailable());
    runTapRoute(route, url, {
      gallery: (picture) => { setGalleryUsed(true); setPictureUrl(picture); },
      browser: openLink,
      // The server wants a certificate the browser cannot present: the screen where one is set.
      servers: () => router.push('/servers' as never),
      // The lock setting is read inside the press, after the mark, not kept in a hook: this card would draw again on every auth change.
      viewer: () => void sharedFileViewer().press(
        key,
        sent,
        (next) => { if (mounted.current) setState(next); },
        { timestamp, readLock: isAppLockOn, stillWanted: () => mounted.current },
      ),
    });
  };

  const detail = undelivered
    ? `${meta} — ${ERROR_TEXT[file.error ?? ''] ?? 'not attached'}`
    : loading ? 'Opening, tap to cancel'
    : failed ? failureText(state.reason, url ?? undefined)
    : meta;

  return (
    <>
    <TouchableOpacity
      activeOpacity={0.7}
      disabled={!url}
      onPress={(event) => press(event?.nativeEvent?.timestamp)}
      accessibilityRole="button"
      accessibilityLabel={`${file.name}, ${detail}`}
      accessibilityHint={loading ? 'Cancels opening the file' : 'Opens the file'}
      accessibilityState={{ disabled: !url, busy: loading }}
      // The link below sits inside this touchable, where a screen reader cannot reach it.
      accessibilityActions={cardActions(failed, !!url)}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === OPEN_IN_BROWSER_ACTION && url) openLink(url);
      }}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 8,
        paddingHorizontal: 10,
        marginVertical: 3,
        borderRadius: 10,
        borderWidth: 0.5,
        borderColor: Theme.border + '60',
        backgroundColor: Theme.card,
      }}
    >
      {kind === 'image' && url ? (
        <Image source={serverImageSource(url)} style={{ width: 40, height: 40, borderRadius: 6, flexShrink: 0 }} />
      ) : (
        <RNView
          style={{
            width: 40,
            height: 40,
            flexShrink: 0,
            borderRadius: 6,
            alignItems: 'center',
            justifyContent: 'center',
            backgroundColor: color + '18',
            borderWidth: 0.5,
            borderColor: color + '40',
          }}
        >
          <RNText style={{ fontSize: 9, fontWeight: '700', color }}>{label.slice(0, 4)}</RNText>
        </RNView>
      )}

      <RNView style={{ flex: 1, minWidth: 0 }}>
        <RNText style={{ fontSize: 13, fontWeight: '600', color: Theme.text }} numberOfLines={1}>
          {file.name}
        </RNText>
        {/* What went wrong, and what to do, has to be readable at the largest text size. */}
        <RNText style={{ fontSize: 11, color: failed ? Theme.red : Theme.textDim }} numberOfLines={failed || loading ? 3 : 1}>
          {detail}
        </RNText>
        {failed && !!url && (
          <TouchableOpacity
            onPress={() => openLink(url)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 16 }}
            accessibilityRole="link"
            accessibilityLabel={`Open ${file.name} in browser`}
          >
            <RNText style={{ fontSize: 11, color: Theme.blue }} numberOfLines={2}>Open in browser</RNText>
          </TouchableOpacity>
        )}
      </RNView>

      {loading ? (
        <ActivityIndicator size="small" color={Theme.textMuted} />
      ) : (
        !!url && <Feather name="external-link" size={14} color={Theme.textMuted} />
      )}
    </TouchableOpacity>
    {galleryUsed && <ImageViewer uri={pictureUrl} onClose={() => setPictureUrl(null)} />}
    </>
  );
}

export function SentFileBlock({ files }: { files: SentFileData[] }) {
  if (files.length === 0) return null;
  const caption = files.find(f => f.caption)?.caption;
  return (
    <RNView style={{ paddingVertical: 2 }}>
      <RNView style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
        <Feather name="download" size={10} color={Theme.textDim} />
        <RNText style={{ fontSize: 11, color: Theme.textDim }}>
          {files.length === 1 ? 'Sent you a file' : `Sent you ${files.length} files`}
        </RNText>
      </RNView>
      {!!caption && (
        <RNText style={{ fontSize: 13, color: Theme.textMuted, marginTop: 2 }}>{caption}</RNText>
      )}
      {files.map((file, i) => (
        <FileCard key={`${file.storage_id ?? file.name}-${i}`} file={file} />
      ))}
    </RNView>
  );
}
