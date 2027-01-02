// A design card's pictures on the phone (contracts/designCard; the web's
// components/decisions/DesignStage): what the person came to look at, straight
// under the question. Several designed options are versions: they swipe, the
// next one peeking in, each with its pick under it. One is a design to ship or
// not: its screens swipe, its answers under them. Either way the pictures are as
// large as one screen holds with an answer in view (contracts/designLayout). A tap opens a picture at full size in the gallery
// (ImageGallery: pinch, page, drag away), where the labels step between
// versions, a version with a page can be tried, and the one on screen picked.
//
// Who may pick and what a pick does are the answer controls' (AnswerControls):
// `row` draws an option's own answer row, `pick` is a press of it.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, useWindowDimensions, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import { designFrames, designOptionName, designOptions, designScreen, designTiles, type DesignFrame, type DesignShot } from '@codecast/shared/contracts/designCard';
import { SWIPE, swipePicture } from '@codecast/shared/contracts/designLayout';
import { pageEmbedUrl } from '@codecast/shared/contracts';
import type { SessionDecisionItem } from '@codecast/web/store/inboxStore';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { pageGateKeys, usePageEmbedQuery, type PageInfo } from '@codecast/web/hooks/pageEmbedQuery';
import { useClosedPicture } from '@codecast/web/hooks/useClosedPicture';
import { closedPictureOf } from '@codecast/web/lib/closedPictures';
import { useConvexAuth } from 'convex/react';
import { Text } from '@/components/Themed';
import { ClosedPictureBox } from '@/components/ClosedPicture';
import { ImageGallery } from '@/components/ImageGallery';
import { RecordingMask } from '@/components/RecordingMask';
import { getActiveScheme, themedStyles, useTheme } from '@/constants/Theme';
import { CONVEX_ORIGIN } from '@/lib/convex';
import { optionalNative } from '@/lib/optionalNative';
import { serverImageSource, serverWebNavigationAllowed, serverWebSource } from '@/lib/serverSources';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const WebViewComp: any = optionalNative('RNCWebViewModule', () => require('react-native-webview').WebView);

export type DesignDecision = Pick<SessionDecisionItem, 'options' | 'today_shots'>;
export type DesignPick = { onPick: (index: number) => void; held?: (index: number) => string | undefined; toggles?: boolean; picked?: (index: number) => boolean };

const GAP = 12;
/** An answer under a picture stays readable at this width. */
const MIN_CELL = 180;
/** An answer row's height until it is measured, and the Today and New switch with its gap. */
const ROW = 56;
const FLIP = 54;
/** When a pushed screen's place is read again, in ms after its first layout. */
const SETTLES = [50, 150, 400];

const ratioOf = (s: DesignShot | undefined): number | undefined => (s?.width && s.height ? s.width / s.height : undefined);
/** The shape of a frame whose picture's size is not known, and of one that holds a page. */
const shapeOf = (size: DesignShot | undefined): number => ratioOf(size) ?? (size ? 1.6 : 0.6);

export function DesignStage({ decision, decisionId, row, below = 0, pick, chosen }: {
  decision: DesignDecision;
  decisionId: string;
  /** An option's answer row, under its picture. Absent where the decision is only read. */
  row?: (index: number) => ReactNode;
  /** The height of one design's answers, which stand under its pictures. */
  below?: number;
  pick?: DesignPick;
  /** The options answered with, where the decision is only read. */
  chosen?: readonly number[];
}) {
  const Theme = useTheme();
  const designed = useMemo(() => designOptions(decision), [decision]);
  const frames = useMemo(() => designFrames(decision), [decision]);
  const [width, setWidth] = useState(0);
  const [today, setToday] = useState(false);
  const [view, setView] = useState<{ index: number; live: boolean } | null>(null);
  const versions = designed.length > 1;
  const open = (option: number | null, nth: number, live: boolean) => setView({ index: Math.max(0, frames.findIndex((f) => f.option === option && f.nth === nth)), live });
  const screen = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const stage = useRef<View>(null);
  // Where the stage starts before anything is scrolled or opened above it, and the tallest answer row. What the person
  // opens later never resizes the pictures.
  const [top, setTop] = useState<number>();
  const [under, setUnder] = useState(0);
  // A pushed screen's navigation bar moves the stage down a few frames after the first layout, which no layout event
  // tells, so the top is read again until the screen stands still.
  const laidOut = width > 0;
  useEffect(() => {
    if (!laidOut) return;
    const read = () => stage.current?.measureInWindow?.((_x, y) => setTop((was) => Math.max(was ?? 0, y)));
    read();
    const again = SETTLES.map((ms) => setTimeout(read, ms));
    return () => again.forEach(clearTimeout);
  }, [laidOut]);
  const screens = versions ? designed.map((i) => [i, 0] as const) : designed.flatMap((i) => Array.from({ length: Math.max(1, decision.options[i]!.shots?.length ?? 0) }, (_, nth) => [i, nth] as const));
  const ratios = screens.map(([i, nth]) => shapeOf(designScreen(decision, i, nth, false).size));
  const widest = Math.max(...ratios);
  const most = screens.length > 1 ? width * (versions ? SWIPE.versions : SWIPE.one) : width;
  const picture = swipePicture({
    ratios,
    width: most,
    // A card in a transcript can start anywhere; it is read near the top of the screen.
    height: screen.height - Math.min(top ?? Infinity, screen.height * 0.3) - insets.bottom - (decision.today_shots?.length ? FLIP : 0) - (versions ? 0 : below) - GAP * 2,
    under: versions ? (under || ROW) + 10 : 0,
  });
  const shot = (i: number, nth: number) => {
    const { shot, page, absent, size } = designScreen(decision, i, nth, today);
    const ratio = shapeOf(size);
    const box = { width: Math.round(Math.min(most, picture * ratio)) || undefined, aspectRatio: ratio, alignSelf: 'center' as const };
    if (absent) return <View style={[styles.shot, styles.absent, box]}><Text style={styles.flipText}>Not there today</Text></View>;
    return (
      <Shot
        shot={shot}
        box={box}
        name={shot?.alt ?? designOptionName(decision.options[i])}
        page={page}
        decisionId={decisionId}
        onOpen={(live) => open(today ? null : i, nth, live)}
      />
    );
  };
  const wide = Math.round(Math.min(most, Math.max(MIN_CELL, picture * widest)));

  return (
    <View
      ref={stage}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={{ gap: GAP }}
      testID="design-stage"
    >
      {/* Text laid out before the width is known keeps its first line breaks in the narrower cell. */}
      {!laidOut ? null : versions ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} snapToInterval={wide ? wide + GAP : undefined} decelerationRate="fast" contentContainerStyle={styles.swipe} testID="design-versions">
          {designed.map((i) => {
            const on = !!chosen?.includes(i);
            return (
              <View key={i} style={[{ width: wide || undefined, gap: 10 }, !!chosen?.length && !on && { opacity: 0.35 }]} testID={`design-option-${i}`}>
                {shot(i, 0)}
                {row ? <View onLayout={(e) => { const h = e.nativeEvent.layout.height; setUnder((was) => Math.max(was, h)); }}>{row(i)}</View> : (
                  <View style={styles.named}>
                    {on ? <Feather name="check" size={15} color={Theme.green} /> : null}
                    <Text style={styles.name}>{designOptionName(decision.options[i])}</Text>
                  </View>
                )}
                {(decision.options[i]!.shots?.length ?? 0) > 1 ? (
                  <View style={styles.more}>
                    {decision.options[i]!.shots!.slice(1).map((s, k) => {
                      const { shot } = designScreen(decision, i, k + 1, today);
                      return shot ? (
                        <Pressable key={k} onPress={() => open(today ? null : i, k + 1, false)} accessibilityRole="imagebutton" accessibilityLabel={shot.alt} style={[styles.small, { aspectRatio: shapeOf(s) }]}>
                          <Picture shot={shot} />
                        </Pressable>
                      ) : null;
                    })}
                  </View>
                ) : null}
              </View>
            );
          })}
        </ScrollView>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={[styles.swipe, { alignItems: 'center' }]} testID="design-screens">
          {screens.map(([i, nth]) => <View key={`${i}:${nth}`}>{shot(i, nth)}</View>)}
        </ScrollView>
      )}
      {decision.today_shots?.length ? (
        <View style={styles.flip}>
          {[true, false].map((t) => (
            <Pressable key={String(t)} onPress={() => setToday(t)} accessibilityRole="button" accessibilityState={{ selected: today === t }} style={[styles.flipSide, today === t && styles.flipOn]}>
              <Text style={[styles.flipText, today === t && { color: Theme.text }]}>{t ? 'Today' : 'New'}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {view ? <DesignViewer decision={decision} decisionId={decisionId} frames={frames} start={view} pick={pick} onClose={() => setView(null)} /> : null}
    </View>
  );
}

function Shot({ shot, box, name, page, decisionId, onOpen }: { shot?: DesignShot; box: ViewStyle; name: string; page?: string; decisionId: string; onOpen: (live: boolean) => void }) {
  return (
    <View style={{ width: box.width, alignSelf: box.alignSelf }}>
      <Pressable onPress={() => onOpen(!shot)} accessibilityRole="imagebutton" accessibilityLabel={name} accessibilityHint="Opens it full size" style={[styles.shot, { aspectRatio: box.aspectRatio }]}>
        {shot ? <Picture shot={shot} /> : page ? <View style={StyleSheet.absoluteFill} pointerEvents="none"><LivePage slug={page} decisionId={decisionId} /></View> : null}
      </Pressable>
      {page ? (
        <Pressable onPress={() => onOpen(true)} accessibilityRole="button" accessibilityLabel={`Try ${name}`} hitSlop={8} style={styles.play}>
          <Feather name="play" size={17} color="#fff" style={{ marginLeft: 2 }} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** A closed picture's bytes for the person signed in here, or an ordinary address as it is. */
const useFrameSrc = (frame: Pick<DesignFrame, 'shot'>): string | undefined => {
  const token = closedPictureOf(frame.shot?.src);
  const { picture } = useClosedPicture(token);
  return token ? (picture.state === 'ready' ? picture.url : undefined) : frame.shot?.src;
};

function Picture({ shot }: { shot: DesignShot }) {
  const token = closedPictureOf(shot.src);
  const { picture, retry } = useClosedPicture(token);
  if (token && picture.state !== 'ready') return <ClosedPictureBox picture={picture} onRetry={retry} />;
  return (
    <RecordingMask on={!!token} style={styles.fill}>
      <Image source={serverImageSource(token && picture.state === 'ready' ? picture.url : shot.src)} style={{ width: '100%', height: '100%' }} resizeMode="cover" accessibilityLabel={shot.alt} />
    </RecordingMask>
  );
}

function DesignViewer({ decision, decisionId, frames, start, pick, onClose }: { decision: DesignDecision; decisionId: string; frames: DesignFrame[]; start: { index: number; live: boolean }; pick?: DesignPick; onClose: () => void }) {
  const insets = useSafeAreaInsets();
  const [live, setLive] = useState(start.live);
  // Pages opened once stay, so going to another version and back keeps what was done in them.
  const [opened, setOpened] = useState<readonly string[]>(() => (start.live && frames[start.index]?.page ? [frames[start.index]!.page!] : []));
  const several = designOptions(decision).length > 1;
  const showsPage = (f: DesignFrame | undefined) => !!f?.page && (live || !f.shot);
  const label = (f: DesignFrame) => {
    const many = frames.filter((g) => g.option === f.option).length > 1;
    const screen = f.shot?.label ?? String(f.nth + 1);
    if (f.option !== null && !several && !decision.today_shots?.length) return many ? screen : designOptionName(decision.options[f.option]);
    const whose = f.option === null ? 'Today' : several ? designOptionName(decision.options[f.option]) : 'New';
    return many ? `${whose} · ${screen}` : whose;
  };
  const visit = (f: DesignFrame | undefined, on: boolean) => { if (f?.page && (on || !f.shot) && !opened.includes(f.page)) setOpened([...opened, f.page]); };
  return (
    <ImageGallery
      items={frames}
      useSrc={useFrameSrc}
      initialIndex={start.index}
      visible
      onClose={onClose}
      unrecorded
      cover={(at) => {
        const f = frames[at];
        const pages = showsPage(f) && !opened.includes(f!.page!) ? [...opened, f!.page!] : opened;
        // A page out of view is see-through, never display none: iOS reloads a web view that was taken off the screen.
        return <>{showsPage(f) ? <View pointerEvents="none" style={styles.behind} /> : null}{pages.map((slug) => {
          const away = !(showsPage(f) && f!.page === slug);
          return (
            <View key={slug} testID={`design-page-${slug}`} pointerEvents={away ? 'none' : 'auto'} accessibilityElementsHidden={away} importantForAccessibility={away ? 'no-hide-descendants' : 'auto'} style={[styles.page, { top: insets.top + 56, bottom: insets.bottom + 118 }, away && { opacity: 0 }]}>
              <LivePage slug={slug} decisionId={decisionId} />
            </View>
          );
        })}</>;
      }}
      foot={(at, go) => {
        const f = frames[at] ?? frames[0]!;
        const option = f.option ?? (several ? null : designOptions(decision)[0]!);
        const held = option !== null ? pick?.held?.(option) : undefined;
        return (
          <View style={{ gap: 10 }}>
            {frames.length > 1 ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.labels}>
                {frames.map((g, i) => (
                  <Pressable key={i} onPress={() => { visit(g, live); go(i); }} accessibilityRole="button" accessibilityState={{ selected: i === at }} style={[styles.label, i === at && styles.labelOn]}>
                    <Text style={[styles.labelText, i === at && { color: '#fff' }]}>{label(g)}</Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : null}
            <View style={styles.acts}>
              {f.page && f.shot ? (
                <Pressable onPress={() => { visit(f, !live); setLive(!live); }} accessibilityRole="button" style={[styles.label, styles.labelOn]}>
                  <Text style={[styles.labelText, { color: '#fff' }]}>{showsPage(f) ? 'Picture' : 'Try it'}</Text>
                </Pressable>
              ) : null}
              {pick && option !== null ? (
                <Pressable disabled={!!held} accessibilityRole="button" accessibilityHint={held} onPress={() => { if (!pick.toggles) onClose(); pick.onPick(option); }} style={[styles.pick, !!held && { opacity: 0.45 }]} testID="design-pick">
                  <Text style={styles.pickText}>{`${several ? (pick.picked?.(option) ? 'Picked: ' : 'Pick ') : ''}${designOptionName(decision.options[option])}`}</Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        );
      }}
    />
  );
}

/** A version's page, usable, past its gates for the people the card asks. */
function LivePage({ slug, decisionId }: { slug: string; decisionId: string }) {
  const { isAuthenticated } = useConvexAuth();
  usePageEmbedQuery(useMemo(() => (isAuthenticated ? { pages: [{ slug, decision: decisionId }] } : 'skip' as const), [slug, decisionId, isAuthenticated]));
  const info = useInboxStore((s) => (s as any).pageEmbeds?.[slug]) as PageInfo | undefined;
  const [src, setSrc] = useState<string>();
  // Fixed once framed: a new version or comment under the reader never reloads what they are trying.
  if (!src && info && !info.locked && !info.missing) setSrc(pageEmbedUrl(CONVEX_ORIGIN, slug, getActiveScheme(), pageGateKeys(info), info.version, true));
  if (!WebViewComp || info?.locked || info?.missing) {
    return <View style={styles.note}><Text style={styles.noteText}>{info?.locked ? 'Locked for this account' : info?.missing ? 'This page is gone' : 'Update the app to try this here'}</Text></View>;
  }
  if (!src) return <View style={styles.note}><ActivityIndicator /></View>;
  return (
    <WebViewComp
      source={serverWebSource(src)}
      onShouldStartLoadWithRequest={(req: { url: string; isTopFrame?: boolean }) => serverWebNavigationAllowed(src, req)}
      javaScriptEnabled
      setSupportMultipleWindows={false}
      style={{ flex: 1, backgroundColor: '#fff' }}
    />
  );
}

/** A design card's question, and its words behind one icon so nothing stands between the question and the pictures. */
export function DesignHead({ children, words }: { children: ReactNode; words?: ReactNode }) {
  const Theme = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <View style={styles.head}>
        <View style={{ flex: 1 }}>{children}</View>
        {words ? (
          <Pressable onPress={() => setOpen((o) => !o)} accessibilityRole="button" accessibilityLabel="Background" accessibilityState={{ expanded: open }} hitSlop={10} style={styles.info} testID="design-info">
            <Feather name="info" size={19} color={open ? Theme.text : Theme.textMuted} />
          </Pressable>
        ) : null}
      </View>
      {open ? words : null}
    </View>
  );
}

/** How tall a folded card's pictures are: enough to tell versions apart, with the conversation still in view. */
const TILE = 168;

/** The pictures in a row, each with its name, where the card is docked over a conversation. A tap opens one full size,
 *  where it can be picked. */
export function DesignStrip({ decision, decisionId, pick }: { decision: DesignDecision; decisionId: string; pick?: DesignPick }) {
  const Theme = useTheme();
  const frames = useMemo(() => designFrames(decision), [decision]);
  const [view, setView] = useState<{ index: number; live: boolean } | null>(null);
  const [width, setWidth] = useState(0);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: GAP }} testID="design-strip">
        {designTiles(decision).map(({ option, nth, shot, name }) => {
          const ratio = shapeOf(shot);
          const wide = Math.min(TILE * ratio, (width || 320) * SWIPE.versions);
          return (
            <Pressable key={`${option}:${nth}`} onPress={() => setView({ index: frames.findIndex((f) => f.option === option && f.nth === nth), live: !shot })} accessibilityRole="imagebutton" accessibilityLabel={name} accessibilityHint="Opens it full size" style={[styles.tile, { width: Math.max(96, wide) }]} testID={`design-tile-${option}`}>
              <View style={[styles.tilePicture, { width: wide, aspectRatio: ratio }]}>
                {shot ? <Picture shot={shot} /> : <Feather name="play" size={22} color={Theme.textMuted} />}
              </View>
              <Text style={styles.tileName} numberOfLines={2}>{name}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
      {view ? <DesignViewer decision={decision} decisionId={decisionId} frames={frames} start={view} pick={pick} onClose={() => setView(null)} /> : null}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  shot: { borderRadius: 14, overflow: 'hidden', backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  play: { position: 'absolute', right: 10, bottom: 10, width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(22,21,20,0.86)' },
  named: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  name: { fontSize: 15, fontWeight: '600', color: Theme.text, flexShrink: 1 },
  more: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  small: { height: 64, borderRadius: 8, overflow: 'hidden', backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  fill: { width: '100%', height: '100%' },
  swipe: { flexGrow: 1, justifyContent: 'center', gap: GAP },
  tile: { gap: 6 },
  tileName: { fontSize: 13, lineHeight: 17, fontWeight: '500', color: Theme.text },
  tilePicture: { borderRadius: 10, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  flip: { flexDirection: 'row', alignSelf: 'center', padding: 3, borderRadius: 99, backgroundColor: Theme.bgAlt },
  flipSide: { minHeight: 36, paddingHorizontal: 18, borderRadius: 99, justifyContent: 'center' },
  flipOn: { backgroundColor: Theme.card },
  absent: { alignItems: 'center', justifyContent: 'center' },
  flipText: { fontSize: 13, fontWeight: '500', color: Theme.textMuted },
  behind: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#000' },
  page: { position: 'absolute', left: 0, right: 0, backgroundColor: '#fff', borderRadius: 14, overflow: 'hidden' },
  note: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16, backgroundColor: Theme.bgAlt },
  noteText: { fontSize: 13, color: Theme.textMuted, textAlign: 'center' },
  labels: { flexGrow: 1, justifyContent: 'center', gap: 4, paddingHorizontal: 12 },
  label: { minHeight: 40, paddingHorizontal: 14, borderRadius: 99, justifyContent: 'center' },
  labelOn: { backgroundColor: 'rgba(255,255,255,0.16)' },
  labelText: { fontSize: 14, color: '#cfcfca' },
  acts: { flexDirection: 'row', justifyContent: 'center', gap: 10, paddingHorizontal: 12 },
  pick: { minHeight: 44, paddingHorizontal: 20, borderRadius: 99, justifyContent: 'center', backgroundColor: '#fff', flexShrink: 1 },
  pickText: { fontSize: 15, fontWeight: '600', color: '#161514' },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  info: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
}));
