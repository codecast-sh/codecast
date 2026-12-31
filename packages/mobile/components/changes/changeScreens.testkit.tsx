// What the change screens' mount tests stand on: the real inbox store, hooks, model and phone components, over a server
// that answers by function name (web test-helpers/missingBackend), with the native parts as named hosts and the
// popups, routes and shares recorded. Import it before any screen.
import { mock } from 'bun:test';
import React from 'react';
import type { ReactTestInstance, ReactTestRenderer } from 'react-test-renderer';

type Button = { text: string; style?: string; onPress?: () => void };
type Item = { label: string; detail?: string; selected?: boolean; destructive?: boolean; onPress: () => void };
export type Popup = { kind: 'alert'; title: string; message?: string; buttons: Button[] } | { kind: 'sheet'; title?: string; items: Item[] } | { kind: 'prompt'; title: string; accepts?: (t: string) => boolean; onSubmit: (t: string) => void };

export const pushed: string[] = [];
export const popups: Popup[] = [];
export const shares: string[] = [];
export const sent: unknown[][] = [];
export const actions: Array<{ name: string; args: unknown }> = [];
/** What a server action answers; an Error is thrown, a map answers by name. */
export const actionAnswer: { value: unknown; by: Record<string, unknown> } = { value: undefined, by: {} };
export const params: { value: Record<string, string> } = { value: {} };
export const answers: Record<string, unknown> = {};
/** Queries still being read, by name, for a cold load. */
export const reading = new Set<string>();

type Listener = () => void;
const keyboard = new Map<string, Set<Listener>>();
/** The keyboard comes up or goes away, as iOS says it. */
export const keyboardMoves = (up: boolean) => during(() => { for (const f of [...(keyboard.get(up ? 'keyboardWillShow' : 'keyboardWillHide') ?? [])]) f(); });

const el = (name: string) => name;
const colours = new Proxy({}, { get: (_t, k) => `<${String(k)}>` });
const router = { push: (r: string) => { pushed.push(r); }, replace: (r: string) => { pushed.push(`replace ${r}`); }, back: () => {}, canGoBack: () => true };

/** Every section with its rows, as React Native's own draws them. */
function SectionList({ sections, renderItem, renderSectionHeader, renderSectionFooter, ListHeaderComponent, keyExtractor, testID }: any) {
  return React.createElement('SectionList', { testID }, ListHeaderComponent, ...sections.map((section: any) => (
    <React.Fragment key={section.key}>
      {renderSectionHeader({ section })}
      {section.data.map((item: any, index: number) => <React.Fragment key={keyExtractor(item)}>{renderItem({ item, index, section })}</React.Fragment>)}
      {renderSectionFooter({ section })}
    </React.Fragment>
  )));
}

mock.module('react-native', () => ({
  unstable_TextAncestorContext: React.createContext(false),
  ...Object.fromEntries(['View', 'Text', 'Pressable', 'TouchableOpacity', 'ScrollView', 'ActivityIndicator', 'KeyboardAvoidingView', 'Image', 'TextInput', 'Modal'].map((n) => [n, el(n)])),
  SectionList,
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1, absoluteFill: {} },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
  Keyboard: { isVisible: () => false, metrics: () => undefined, addListener: (e: string, f: Listener) => { const at = keyboard.get(e) ?? keyboard.set(e, new Set()).get(e)!; at.add(f); return { remove: () => { at.delete(f); } }; } },
  Appearance: { getColorScheme: () => 'light', addChangeListener: () => ({ remove: () => {} }) },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Dimensions: { get: () => ({ width: 390, height: 844, fontScale: 1, scale: 3 }), addEventListener: () => ({ remove: () => {} }) },
  useWindowDimensions: () => ({ width: 390, height: 844, fontScale: 1, scale: 3 }),
}));
mock.module('@/components/KeyboardAvoidingView', () => ({ KeyboardAvoidingView: el('KeyboardAvoidingView') }));
mock.module('expo-router', () => ({ useRouter: () => router, router, useLocalSearchParams: () => params.value, Stack: { Screen: ({ options }: any) => React.createElement('Header', { testID: 'header', title: options.title, right: !!options.headerRight }, options.headerRight?.()) } }));
mock.module('expo-web-browser', () => ({ openBrowserAsync: async () => ({}) }));
mock.module('expo-haptics', () => ({ selectionAsync: async () => {} }));
mock.module('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }), SafeAreaView: el('SafeAreaView') }));
mock.module('@expo/vector-icons/Feather', () => ({ default: el('Feather') }));
mock.module('@expo/vector-icons/FontAwesome', () => ({ default: el('FontAwesome') }));
const Svg = el('Svg');
mock.module('react-native-svg', () => ({ default: Svg, Svg, ...Object.fromEntries(['Path', 'Circle', 'Line', 'Rect', 'G', 'Polyline', 'Polygon', 'Text', 'Defs', 'ClipPath', 'SvgXml'].map((n) => [n, el(n)])) }));
mock.module('@/components/Themed', () => ({ Text: el('Text'), TextInput: el('TextInput'), View: el('View') }));
mock.module('@/constants/Theme', () => ({
  CHROME_FONT_CAP: 1.3, Theme: colours, useTheme: () => colours, themedStyles: (f: (t: unknown) => unknown) => f(colours),
  Spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32, xxxl: 48 }, BorderRadius: { sm: 4, md: 8, lg: 12 }, chipShell: {}, chipText: {}, chipTint: () => ({}), mixHex: () => '<mix>', useActiveScheme: () => 'light',
}));
mock.module('@/constants/fonts', () => ({ codeFont: {}, Mono: {}, uiFace: (f: unknown) => f }));
mock.module('@/hooks/useTextSize', () => ({ useTextSize: () => 1 }));
mock.module('@/lib/textSize', () => ({ sizeStyle: (s: unknown) => s, sizedText: (fontSize: number, lineHeight?: number) => ({ fontSize, lineHeight }) }));
mock.module('@/lib/clipboard', () => ({ copyToClipboard: async () => {} }));
mock.module('@/lib/shareLink', () => ({ shareLink: (u: string) => { shares.push(u); }, shareText: () => {} }));
mock.module('@/lib/tabNavigation', () => ({ goToTab: () => {}, isTabAddress: () => false }));
mock.module('@/lib/links', () => ({ WEB_ORIGIN: 'https://codecast.sh', openInBrowser: async (u: string) => { pushed.push(`browser ${u}`); }, openLink: async (u: string) => { pushed.push(u); }, openAppRoute: (_r: unknown, to: string) => { pushed.push(to); } }));
mock.module('@/lib/popups', () => ({
  appAlert: (title: string, message?: string, buttons: Button[] = [{ text: 'OK' }]) => { popups.push({ kind: 'alert', title, message, buttons }); },
  showActionSheet: (title: string | undefined, items: Item[]) => { popups.push({ kind: 'sheet', title, items }); },
  appPrompt: (title: string, o: { accepts?: (t: string) => boolean; onSubmit: (t: string) => void }) => { popups.push({ kind: 'prompt', title, ...o }); },
}));
mock.module('@/lib/dictation', () => ({ useDictation: () => ({ shown: false, sendWaiting: false, onSelectionChange: () => {}, placeholder: (p: string) => p, send: (go: () => void) => go() }) }));
mock.module('@/hooks/useAndroidImeInset', () => ({ useAndroidImeInset: () => 0 }));
mock.module('@/components/DictateControls', () => ({ DICTATE_SEND_SLOP: {}, DictateControls: () => null }));
mock.module('@/components/session/MessageComposer', () => ({ dispatchComposerSend: (...a: unknown[]) => { sent.push(a); } }));
mock.module('@/components/SessionItem', () => ({ SessionItem: el('SessionItem'), formatRelativeTime: () => 'now', InboxRowEnvProvider: ({ children }: any) => children }));
mock.module('@/components/nav/MenuButton', () => ({ MenuButton: () => null }));
mock.module('@/components/marks', () => ({ ROW_MARK: 16, WebIcon: ({ icon }: { icon: { displayName?: string } }) => React.createElement('WebIcon', { name: icon?.displayName }), EntityKindIcon: ({ type }: { type: string }) => React.createElement('Kind', { testID: `kind-${type}` }), TaskStatusMark: () => null, useWebColor: () => '<web>', PriorityMark: () => null, SessionStatusMark: () => null, PlanStatusMark: () => null, ProjectStatusMark: () => null, GoalStatusMark: () => null, HealthDot: () => null, planStatusOf: () => ({}), webLook: (table: unknown) => table }));
mock.module('@/components/owners/OwnerFace', () => ({ PersonFace: ({ name }: { name: string }) => React.createElement('Face', { testID: `face-${name}` }) }));
mock.module('@/components/RelativeTime', () => ({ RelativeTime: el('RelativeTime') }));
mock.module('@/components/CollapsibleBody', () => ({ CollapsibleBody: ({ children }: any) => children }));
mock.module('@/components/MarkdownRenderer', () => ({ MarkdownContent: ({ text }: { text: string }) => React.createElement('Text', null, text) }));
mock.module('@/components/CastDiff', () => ({
  DiffFileHeader: ({ path }: { path: string }) => React.createElement('Text', null, path),
  FileDiffCards: ({ files, bare = [] }: { files: Array<{ path: string }>; bare?: Array<{ path: string }> }) => [...files.map((f) => React.createElement('Text', { key: f.path, testID: 'file-diff' }, f.path)), ...bare.map((f) => React.createElement('Text', { key: f.path, testID: 'file-bare' }, f.path))],
}));
mock.module('@/components/decisions/DecisionCard', () => ({ DecisionCard: ({ decisionRef, question }: { decisionRef: string; question?: string | null }) => React.createElement('DecisionCard', { testID: 'decision-card', decisionRef, question }) }));
mock.module('@/components/BottomSheet', () => ({ BottomSheet: ({ children }: any) => React.createElement('Sheet', { testID: 'sheet' }, children), useRunAfterDismiss: (close: () => void) => ({ run: (f: () => void) => { close(); f(); }, onDismiss: () => {} }) }));
mock.module('@/components/decisions/DecisionThread', () => ({ DecisionThread: () => null }));

const backend = await import('../../../web/test-helpers/missingBackend');
await backend.installMissingBackend({ answers });
const { getFunctionName } = await import('convex/server');
const convexReact = { ...(await import('convex/react')) };
// One function to a name, as Convex's own is stable between renders.
const calls = new Map<string, (args: unknown) => Promise<unknown>>();
const callOf = (name: string) => calls.get(name) ?? calls.set(name, async (args) => { actions.push({ name, args }); const said = name in actionAnswer.by ? actionAnswer.by[name] : actionAnswer.value; if (said instanceof Error) throw said; return said; }).get(name)!;
mock.module('convex/react', () => ({ ...convexReact, useAction: (ref: any) => callOf(getFunctionName(ref)) }));
const read = { ...(await import('@codecast/web/hooks/useQueryNoThrow')) };
mock.module('@codecast/web/hooks/useQueryNoThrow', () => ({
  ...read,
  useQueryNoThrow: (ref: any, args: any, opts: any) => {
    const answer = read.useQueryNoThrow(ref, args, opts);
    return reading.has(getFunctionName(ref)) ? { ...answer, data: undefined, error: null } : answer;
  },
}));
await backend.seedViewer();
export const { fixtureId, TEAM_ID, VIEWER_ID } = backend;

export const { useInboxStore } = await import('@codecast/web/store/inboxStore');
export const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const first = { ...(useInboxStore.getState() as any) };
/** Store actions called, by name and arguments, for the ones a test watches. */
export const acted: unknown[][] = [];
export const spy = (name: string, answer?: unknown) => set({ [name]: async (...a: unknown[]) => { acted.push([name, ...a]); return answer; } });

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const noisy = console.error;
// An update that never settles fails where it happens instead of hanging the run.
console.error = (...args: unknown[]) => { if (String(args[0]).includes('Maximum update depth')) throw new Error(String(args[0])); if (!String(args[0]).includes('react-test-renderer is deprecated')) noisy(...args); };
const TestRenderer = await import('react-test-renderer');

const SPIED = ['updateCodeChange', 'linkCodeChangeTask', 'dropCodeChange', 'shareCodeChange', 'stopLineRun', 'sendMessage'];
let mounted: ReactTestRenderer | null = null;
export async function reset(): Promise<void> {
  if (mounted) await TestRenderer.act(async () => mounted!.unmount());
  mounted = null;
  for (const list of [pushed, popups, shares, sent, actions, acted]) list.length = 0;
  reading.clear();
  actionAnswer.value = undefined;
  actionAnswer.by = {};
  params.value = {};
  for (const k of Object.keys(answers)) delete answers[k];
  const { clientState } = useInboxStore.getState() as any;
  set({
    syncRole: 'solo', pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, shippingRuns: {}, shippingShippers: {}, checkouts: {}, deployTargets: {}, deployReach: {}, teamDeploys: {}, decisionDetails: {}, sessionDecisions: {}, commits: {}, sessions: {}, messages: {},
    repoCompares: {}, pullRequests: {}, pullRequestDetails: {}, taskEvidence: {}, tasks: {}, clientState: { ...clientState, ui: { ...clientState.ui, page_filters: undefined, pr_merge_method: undefined, pr_delete_branch: undefined } },
    ...Object.fromEntries(SPIED.map((k) => [k, first[k]])),
  });
}

const settle = () => new Promise((r) => setTimeout(r, 15));
export async function show(node: React.ReactElement): Promise<void> {
  await TestRenderer.act(async () => { mounted = TestRenderer.create(node); await settle(); });
  await TestRenderer.act(settle);
}

const isHost = (n: ReactTestInstance) => typeof n.type === 'string';
export const all = (id: string | RegExp): ReactTestInstance[] => mounted!.root.findAll((n) => isHost(n) && (typeof id === 'string' ? n.props.testID === id : id.test(String(n.props.testID ?? ''))));
export const one = (id: string | RegExp): ReactTestInstance | null => all(id)[0] ?? null;
/** Whether something is drawn. A failed match on the node itself would print the whole tree. */
export const has = (id: string | RegExp): boolean => all(id).length > 0;
export function words(n: ReactTestInstance | null | string = mounted!.root): string {
  if (n === null) return '';
  return typeof n === 'string' ? n : n.children.map((c) => words(c as ReactTestInstance | string)).join('');
}
export const press = async (id: string | RegExp) => {
  const n = one(id);
  if (!n || n.props.disabled) throw new Error(`nothing to press at ${id}`);
  await TestRenderer.act(async () => { n.props.onPress(); await settle(); });
};
export const typeIn = (id: string, text: string) => TestRenderer.act(async () => { one(id)!.props.onChangeText(text); });
/** Press a popup's choice, in the newest one. */
export const choose = async (label: string) => {
  const p = popups.at(-1)!;
  const at = p.kind === 'alert' ? p.buttons.find((b) => b.text === label) : p.kind === 'sheet' ? p.items.find((i) => i.label === label) : p.kind === 'prompt' && p.confirm === label ? { onPress: () => p.onSubmit('') } : undefined;
  if (!at) throw new Error(`no ${label} in ${JSON.stringify(p)}`);
  await TestRenderer.act(async () => { at.onPress?.(); await settle(); });
};
export const during = (work: () => void) => TestRenderer.act(async () => { work(); await settle(); });
