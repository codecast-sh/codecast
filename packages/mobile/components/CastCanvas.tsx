import React, { useMemo, useState } from 'react';
import {
  StyleSheet,
  TouchableOpacity,
  View as RNView,
} from 'react-native';
import { CoverModal } from '@/components/CoverModal';
import { RecordingMask } from '@/components/RecordingMask';
import { Text as RNText } from '@/components/Themed';
import * as Haptics from 'expo-haptics';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { copyToClipboard } from '@/lib/clipboard';
import { openLink, opensInApp } from '@/lib/links';
import { Theme, CHROME_FONT_CAP, themedStyles, useTheme, useAppearanceKey, getActiveScheme } from '@/constants/Theme';
import { buildCanvasShell } from '@/lib/canvasShell';
import { CONVEX_ORIGIN } from '@/lib/convex';
import { useClosedPictures } from '@codecast/web/hooks/useClosedPicture';
import { closedPicturesDrawn, coverClosedPictures, fillClosedPictures } from '@codecast/web/lib/canvasClosedPictures';
import { MEDIA_ORIGIN } from '@codecast/shared/contracts/castPlayer';
import { buildLiveCanvas } from '@codecast/shared/render/liveCanvas';
import { CANVAS_LINK_SETTLE_MS, canvasLinkShown } from '@codecast/shared/render/canvasLink';
import { isLiveCanvas } from '@codecast/shared/render/isLiveCanvas';
import type { PageThemeTokens } from '@codecast/shared/render';
import { solTokens } from '@/lib/solColor';
import { optionalNative } from '@/lib/optionalNative';

// Inline visual canvas — the mobile twin of web's HtmlSnippet. The agent emits a
// ```cast-canvas fenced block and we render it in a WebView, one of two ways, as
// web does. Static HTML/CSS/SVG goes through lib/canvasShell, whose document
// sanitizes it with a vendored DOMPurify BEFORE it touches the DOM. Markup with a
// script gets the document web runs it in (shared/render/liveCanvas): the WebView
// holds our outer page, which holds the canvas in a sandboxed frame. Navigation
// is blocked either way; a tapped link opens through openLink.
//
// react-native-webview is a NATIVE module first bundled after some production
// binaries shipped. Requiring it eagerly on such a binary throws during JS
// evaluation (TurboModuleRegistry.getEnforcing) — which on an OTA-updated app
// means a silent rollback loop (see the gesture-handler saga in _layout.tsx).
// Probe the native module without throwing and fall back to a plain code block
// when it's absent; canvases light up automatically on the next native build.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebViewComp: any = optionalNative('RNCWebViewModule', () => require('react-native-webview').WebView);

// Callers (MarkdownRenderer) check this to fall back to a plain code block on
// binaries without the WebView native module — keeping the fallback at the
// call site avoids a require cycle with the code-block renderer.
export const canvasAvailable = !!WebViewComp;

function solTokensCss(): string {
  return Object.entries(solTokens(Theme))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

// A message whose ENTIRE body is raw HTML (emitted without the cast-canvas
// fence) — web's looksLikeHtml twin, minus the DOMParser confirmation pass
// (no DOM on RN). Codecast's own structured envelopes (skill/context/image and
// hyphenated custom tags) are excluded by the tag regex.
export function looksLikeHtmlMessage(content: string): boolean {
  const t = content.trim();
  if (t.length < 12 || t[0] !== '<' || !t.endsWith('>')) return false;
  if (/^<(skill|context|image)\b/i.test(t)) return false;
  return /^<(!doctype\s|[a-z][a-z0-9]*[\s/>])/i.test(t);
}

// Cheap JS-side title/excerpt extraction for the inline card (no DOM here).
function extractCanvasTitle(code: string): string | null {
  const explicit = code.match(/data-canvas-title\s*=\s*"([^"]{1,120})"/i)?.[1]?.trim();
  if (explicit) return explicit;
  const heading = code.match(/<h[1-6][^>]*>([\s\S]{1,200}?)<\/h[1-6]>/i)?.[1];
  if (heading) {
    const t = heading.replace(/<[^>]+>/g, '').trim();
    if (t) return t.length > 80 ? t.slice(0, 79) + '…' : t;
  }
  return null;
}

function extractExcerpt(code: string): string {
  const text = code
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 140 ? text.slice(0, 139) + '…' : text;
}

// The message list is an INVERTED FlatList — every cell lives under scaleY(-1)
// transforms, and mounting a WKWebView there blanks the whole list surface
// (WebKit compositing under flipped ancestors). So inline we render a light
// summary card, and the real WebView document only mounts inside the
// fullscreen Modal, outside the transformed hierarchy. That also keeps the
// virtualized list cheap when a conversation holds many canvases.
//
// `live` lets the code run its scripts: a canvas an agent wrote as one, never a
// message that merely is HTML.
export function CastCanvas({ code, live = false }: { code: string; live?: boolean }) {
  const Theme = useTheme();
  const appearance = useAppearanceKey();
  const [fullscreen, setFullscreen] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [asked, setAsked] = useState<{ url: string; at: number } | null>(null);
  const insets = useSafeAreaInsets();

  const runs = useMemo(() => live && isLiveCanvas(code, closedPicturesDrawn), [live, code]);
  // The card cannot run a script, and the text in the code is from before one
  // ran ("loading", a counter at 0), so a canvas with a script shows its name only.
  const named = useMemo(() => extractCanvasTitle(code), [code]);
  const title = named ?? (runs ? 'Interactive' : null);
  const excerpt = useMemo(() => (runs ? '' : extractExcerpt(code)), [runs, code]);
  // The canvas document may load nothing but inline and stored images, so a
  // closed picture goes in as the bytes fetched with the reader's sign-in.
  // One with a script gets none: its code could read them and carry them out in a link.
  const closed = useMemo(() => (fullscreen && !runs ? closedPicturesDrawn(code) : []), [fullscreen, runs, code]);
  const pictures = useClosedPictures(closed);
  const drawn = fillClosedPictures(code, closed, pictures, { surface: Theme.bgAlt, text: Theme.textMuted });
  // Build the document only when the modal opens; it bakes the palette's
  // --sol-* tokens, so a scheme or look flip rebuilds it.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shell = useMemo(() => {
    if (!fullscreen) return null;
    if (!runs) return buildCanvasShell(drawn, solTokensCss(), CONVEX_ORIGIN);
    const tokens = Object.fromEntries(Object.entries(solTokens(Theme)).map(([k, v]) => [k.replace(/^--/, ''), v])) as PageThemeTokens;
    return buildLiveCanvas(coverClosedPictures(code, { surface: Theme.bgAlt, text: Theme.textMuted }), { tokens, theme: getActiveScheme(), imageOrigins: [CONVEX_ORIGIN, MEDIA_ORIGIN], inset: '16px 20px' });
  }, [fullscreen, runs, code, drawn, appearance]);

  if (!code.trim() || !WebViewComp) return null;

  const handleCopy = () => {
    copyToClipboard(code);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const close = () => { setFullscreen(false); setAsked(null); };
  const open = (url: string) => {
    setAsked(null);
    // A screen of the app would open under the fullscreen canvas.
    if (opensInApp(url)) close();
    void openLink(url);
  };
  const link = asked && canvasLinkShown(asked.url);

  // Our own documents load; anything else is a tapped link, which opens through
  // openLink (a codecast address on its own screen) and never moves the canvas.
  // A script can ask for an address after any touch, so its canvas only gets it shown.
  const onShouldStart = (req: any) => {
    const url: string = req?.url ?? '';
    if (/^about:(blank|srcdoc)/i.test(url)) return true;
    if (/^(https?:|mailto:|tel:)/i.test(url)) {
      if (!runs) open(url);
      else if (canvasLinkShown(url)) setAsked((was) => (was?.url === url ? was : { url, at: Date.now() }));
    }
    return false;
  };

  return (
    <>
      <TouchableOpacity style={styles.card} onPress={() => setFullscreen(true)} activeOpacity={0.7}>
        <RNView style={styles.cardIconWrap}>
          <FontAwesome name="object-group" size={13} color={Theme.violet} />
        </RNView>
        <RNView style={{ flex: 1, minWidth: 0 }}>
          {!!title && (
            <RNText style={styles.cardTitle} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
              {title}
            </RNText>
          )}
          {!!excerpt && (
            <RNText style={styles.cardExcerpt} numberOfLines={2} maxFontSizeMultiplier={CHROME_FONT_CAP}>
              {excerpt}
            </RNText>
          )}
        </RNView>
        <FontAwesome name="expand" size={12} color={Theme.textDim} />
      </TouchableOpacity>

      <CoverModal
        visible={fullscreen}
        animationType="slide"
        onRequestClose={close}
        supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}
      >
        <RNView style={[styles.fullscreenWrap, { paddingTop: insets.top }]}>
          <RNView style={styles.fullscreenHeader}>
            <RNText style={styles.headerTitle} numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP}>
              {title ?? ''}
            </RNText>
            <RNView style={styles.headerActions}>
              <TouchableOpacity onPress={() => setShowSource((v) => !v)} hitSlop={8} activeOpacity={0.6}>
                <FontAwesome name={showSource ? 'eye' : 'code'} size={13} color={Theme.textDim} />
              </TouchableOpacity>
              <TouchableOpacity onPress={handleCopy} hitSlop={8} activeOpacity={0.6}>
                {copied ? (
                  <FontAwesome name="check" size={14} color={Theme.green} />
                ) : (
                  <FontAwesome name="clipboard" size={14} color={Theme.textDim} />
                )}
              </TouchableOpacity>
              <TouchableOpacity onPress={close} hitSlop={8} activeOpacity={0.6}>
                <FontAwesome name="close" size={16} color={Theme.textMuted} />
              </TouchableOpacity>
            </RNView>
          </RNView>
          {showSource ? (
            <RNView style={styles.sourceWrap}>
              <RNText style={styles.sourceText} selectable>{code}</RNText>
            </RNView>
          ) : (
            shell != null && (
              // The document may hold closed pictures. The recording already
              // paints over every web view while it masks text inputs; the mask
              // keeps that true without the setting.
              <RecordingMask style={styles.canvas}>
                <WebViewComp
                  // Everything reaches onShouldStart: the library hands an address
                  // outside this list to the system browser without asking.
                  originWhitelist={['*']}
                  source={{ html: shell }}
                  onShouldStartLoadWithRequest={onShouldStart}
                  javaScriptEnabled={true}
                  domStorageEnabled={false}
                  allowsInlineMediaPlayback={false}
                  setSupportMultipleWindows={false}
                  style={{ backgroundColor: 'transparent' }}
                />
              </RecordingMask>
            )
          )}
          {asked && link && (
            <RNView style={[styles.linkBar, { bottom: insets.bottom + 12 }]}>
              <TouchableOpacity
                style={styles.linkOpen}
                accessibilityRole="link"
                accessibilityLabel={asked.url}
                onPress={() => { if (Date.now() - asked.at >= CANVAS_LINK_SETTLE_MS) open(asked.url); }}
                activeOpacity={0.6}
              >
                <FontAwesome name="external-link" size={13} color={Theme.blue} />
                <RNView style={{ flex: 1, minWidth: 0 }}>
                  <RNText style={styles.linkSite}>{link.site}</RNText>
                  {!!link.rest && <RNText style={styles.linkRest} numberOfLines={1}>{link.rest}</RNText>}
                </RNView>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setAsked(null)} hitSlop={8} activeOpacity={0.6}>
                <FontAwesome name="close" size={14} color={Theme.textMuted} />
              </TouchableOpacity>
            </RNView>
          )}
        </RNView>
      </CoverModal>
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '40',
    borderRadius: 6,
    backgroundColor: Theme.violet + '0d',
  },
  cardIconWrap: {
    width: 26,
    height: 26,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Theme.violet + '1a',
  },
  cardTitle: {
    fontSize: 12,
    fontWeight: '600',
    color: Theme.text,
  },
  cardExcerpt: {
    fontSize: 11,
    color: Theme.textMuted,
    marginTop: 1,
  },
  headerTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    color: Theme.textMuted,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  sourceWrap: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  sourceText: {
    fontFamily: 'JetBrainsMono-Regular',
    fontSize: 11,
    lineHeight: 16,
    color: Theme.textSecondary,
  },
  canvas: { flex: 1 },
  linkBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
    backgroundColor: Theme.bgAlt,
  },
  linkOpen: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  linkSite: { fontSize: 13, fontWeight: '600', color: Theme.text },
  linkRest: { fontSize: 11, color: Theme.textMuted, marginTop: 1 },
  fullscreenWrap: {
    flex: 1,
    backgroundColor: Theme.bg,
  },
  fullscreenHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
  },
}));
