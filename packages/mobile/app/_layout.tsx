import '@/lib/polyfills';
import { ComposeHost } from '@/components/session/NewSessionSheet';
import { useShareInbox } from '@/lib/shareInbox';
import { sweepFileViewerLeftovers } from '@/lib/fileViewerConfig';
import { usePhoneHandoff } from '@/lib/phoneHandoff';
import { UndoBarHost } from '@/components/UndoBar';
import { PopupHost } from '@/components/PopupHost';
import { SelectTextHost } from '@/components/SelectTextSheet';
import { CommentEditorHost } from '@/components/comments/CommentEditor';
import { BiometricGate } from '@/components/BiometricGate';
import { DarkTheme, DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { useFonts } from 'expo-font';
import { Stack, useRouter, useSegments, usePathname } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import * as SecureStore from 'expo-secure-store';
import { AppState, Platform, TouchableOpacity } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { StatusBar } from 'expo-status-bar';
import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, lazy, Suspense, type ReactNode } from 'react';
import 'react-native-reanimated';
import { GestureHandlerRootView } from '@/lib/gestureHandler';
import { ConvexProvider } from 'convex/react';
import { ConvexAuthProvider } from '@convex-dev/auth/react';

import { paletteFor, setActiveLook, setActiveScheme, useActiveLook, useActiveScheme, type ColorScheme, type Look } from '@/constants/Theme';
import { useColorScheme } from '@/components/useColorScheme';
import { Mono, markLateFacesLoaded, uiFace, useFacesVersion, useLateFacesLoaded } from '@/constants/fonts';
import { resolveMobileLook } from '@/lib/mobileLook';
import { ensureModernFaces } from '@/lib/modernFaces';
import { followServerUiKey, useInboxStore } from '@codecast/web/store/inboxStore';
import { identifyTraits } from '@codecast/shared/analytics';
import { normalizeLocale, setActiveLocale } from '@codecast/shared/i18n';
import { convex } from '@/lib/convex';
import { BOOT_SERVER } from '@/lib/serverConfig';
import { api } from '@codecast/convex/convex/_generated/api';
import { bindCloseAdviceCall } from '@codecast/web/lib/closeAdviceBar';
import { AuthProvider, useAuth } from '@/lib/auth';
import { TextSizeProvider } from '@/hooks/useTextSize';
import { convexAuthStorageKey } from '@/lib/cachePrincipal';
import { createAuthStorage } from '@/lib/authStorage';
import { usePushNotifications } from '@/hooks/usePushNotifications';
import { noteRouteSegments } from '@/lib/tabNavigation';
import { useLiveActivity } from '@/hooks/useLiveActivity';
import { useViewerIdentity } from '@codecast/web/hooks/useTeamRoster';
import { initAnalytics, identifyUser, resetUser, Sentry, trackScreen, wrapRoot } from '@/lib/analytics';
import { redactAccessHeadersInSentry } from '@/lib/accessHeadersConfig';
import { startCallKitBridge, republishVoipToken, notifyCallKitAuth } from '@/lib/calls/callKit';
import { startPhoneScribe } from '@/lib/calls/phoneScribe';
import { clearReadAloudClips } from '@/lib/readAloud/available';
import { STORE_SHOTS } from '@/lib/storeShots/flag';
import { bootMark } from '@/lib/bootProfile';
import { BOOT_FONTS } from '@/lib/bootFonts';
import { PERF_PROBE, probeTouchEnd, setProbeRoute } from '@/lib/perfProbe';
import { noteTouch } from '@/lib/lastTouch';
import { startForegroundSyncTrace } from '@/lib/foregroundSyncTrace';
import { setForegroundRoute, startForegroundResume } from '@/lib/foregroundResume';
import * as Font from 'expo-font';
import { setTaskErrorReporter } from '@codecast/web/lib/taskActions';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { StoreSyncBridge } from '@/components/StoreSyncBridge';
import { DispatchFailureNotice } from '@/components/DispatchFailureNotice';
import { useServerBootRecovery, useServerHealth, useServerLinkWhileSignedIn } from '@/lib/serverSwitch';
import { appAlert } from '@/lib/popups';
import { getCallSnapshot, subscribeCall } from '@/lib/calls/callManager';
import { callIsLive, createOtaApplier } from '@/lib/otaApply';

// A task write the server refuses (createTaskAndAdopt drops its stub) says so,
// as web's toast does.
setTaskErrorReporter((msg, error) => { if (!wasDispatchFailureReported(error)) appAlert('Task', msg); });

const TABS_SCREEN_OPTIONS = { headerShown: false, freezeOnBlur: true };
const CallOverlay = lazy(() => import('@/components/calls/CallOverlay').then((m) => ({ default: m.CallOverlay })));
const PhoneAutoScribe = lazy(() => import('@/components/calls/PhoneAutoScribe').then((m) => ({ default: m.PhoneAutoScribe })));

class OverlayErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? null : this.props.children; }
}


// The keychain-backed token store. AFTER_FIRST_UNLOCK keeps sign-in readable
// on a locked phone, so a huddle answered from the Lock Screen can join; see
// lib/authStorage.
const secureStorage = createAuthStorage(
  SecureStore,
  {
    current: () => AppState.currentState,
    onChange: (listener) => AppState.addEventListener('change', listener),
  },
  { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK },
);

// Dev-only auth injection for simulator e2e harnesses (driven over the Hermes
// inspector): writes a minted token pair into the SAME storage the auth
// provider reads, using its exact key derivation (convexAuthStorageKey).
// Reload after calling; the provider boots signed in. Never bundled in release.
if (__DEV__) {
  (global as any).__devAuth = async (jwt: string, refresh: string) => {
    await secureStorage.setItem(convexAuthStorageKey('__convexAuthJWT'), jwt);
    await secureStorage.setItem(convexAuthStorageKey('__convexAuthRefreshToken'), refresh);
    return "ok";
  };
}

// Close advice on the undo bar (web lib/closeAdviceBar): the one server call.
// In dev, `global.__closeAdviceOverride = (sessions) => ({ results })` answers
// in its place, for a simulator check that must not ask prod about real rows.
bindCloseAdviceCall((sessions, gesture) => {
  const override = __DEV__ ? (global as any).__closeAdviceOverride : undefined;
  if (typeof override === 'function') return Promise.resolve(override(sessions, gesture));
  return convex.action(api.closeAdvice.adviseAfterClose, { sessions, gesture });
});

export {
  ErrorBoundary,
} from 'expo-router';

export const unstable_settings = {
  initialRouteName: '(tabs)',
};

SplashScreen.preventAutoHideAsync();

// The phone never writes the web's Modern switch, only reads it, so the
// server's value wins here and the phone follows the web (lib/mobileLook).
followServerUiKey('modern_style');

function RootLayout() {
  // Already loading since index.ts (lib/bootFonts).
  const [loaded, error] = useFonts(BOOT_FONTS);

  // Initialize analytics AFTER the first mount, never at module-eval. On the
  // Feb App Store binary the Sentry/PostHog native modules are absent; running
  // this before render risks throwing during initial JS evaluation — before
  // expo-updates can mark the OTA "launched" — which silently auto-rolls-back
  // the update (the "stuck on the old version" symptom). Post-mount the app has
  // already rendered, so even a failure here cannot trigger a rollback.
  useEffect(() => {
    initAnalytics();
    redactAccessHeadersInSentry(Sentry);
  }, []);

  useEffect(() => {
    if (error) throw error;
  }, [error]);

  useEffect(() => {
    if (!loaded) return;
    bootMark("fonts-ready");
    void Font.loadAsync({
      'JetBrainsMono-Medium': require('../assets/fonts/JetBrainsMono-Medium.ttf'),
      'JetBrainsMono-Bold': require('../assets/fonts/JetBrainsMono-Bold.ttf'),
      'JetBrainsMono-Italic': require('../assets/fonts/JetBrainsMono-Italic.ttf'),
    }).then(markLateFacesLoaded, () => {});
  }, [loaded]);

  // CallKit + PushKit bridge — mounts once, before any call surface. Safe on

  // binaries without the native module (guarded require → no-op).

  useEffect(() => { if (!STORE_SHOTS) startCallKitBridge(); }, []);
  useEffect(() => { if (!STORE_SHOTS) startPhoneScribe(); }, []);
  // Clips a killed run left behind are deleted before anything can play (never throws; no-op where the module is missing).
  useEffect(() => { if (!STORE_SHOTS) clearReadAloudClips(); }, []);
  // A file viewer open that the app was killed in leaves its folder in Caches.
  useEffect(() => { sweepFileViewerLeftovers(); }, []);

  // Splash stays up past fonts. AuthProvider releases it once the SQLite
  // cache has hydrated (clientStateInitialized) and local boot trust is
  // ready to render — otherwise kill-and-reopen paints the inbox skeleton
  // on an empty store. preventAutoHideAsync above is the hold.

  // Publish the resolved appearance (Settings choice, else the OS setting)
  // into the live palette before paint. Every screen subscribes through
  // useTheme(), so a change here repaints the whole tree.
  const scheme = useColorScheme();
  useLayoutEffect(() => {
    setActiveScheme(scheme);
  }, [scheme]);

  // The look (Classic or Modern, lib/mobileLook) publishes the same way. The
  // splash holds until the cache has hydrated, so a relaunch in Modern paints
  // its first frame in Modern. Faces first: on a binary that embeds Instrument
  // Sans they are marked ready synchronously, before the look flips.
  const look = useInboxStore((s) => resolveMobileLook(s.clientState?.ui));
  useLayoutEffect(() => {
    if (look === 'modern') ensureModernFaces();
    setActiveLook(look);
  }, [look]);

  useEffect(() => {
    if (!loaded) return;

    // Fetch OTA updates in the background, but DON'T reloadAsync() mid-session —
    // that yanks the user out of whatever they're typing/scrolling, and an eager
    // unconditional reload maximizes blast radius if an update is bad (see the
    // OTA dep-skew brick-on-launch history). Instead apply the fetched update the
    // next time the app goes to the background, and never during a live call
    // (lib/otaApply).
    let cancelled = false;
    const ota = createOtaApplier({
      reload: () => {
        Promise.resolve()
          .then(() => (require('expo-updates') as typeof import('expo-updates')).reloadAsync())
          .catch(() => {});
      },
      appState: () => AppState.currentState,
      inCall: () => callIsLive(getCallSnapshot().phase),
    });

    async function checkForUpdates() {
      if (__DEV__) return;
      try {
        // require, not import(): dynamic import() rejects in production
        // bundles on Hermes (chunk-URL resolution needs web "location"),
        // which silently killed the in-session OTA fetch loop.
        const Updates = require('expo-updates') as typeof import('expo-updates');
        const update = await Updates.checkForUpdateAsync();
        if (cancelled || !update.isAvailable) return;
        await Updates.fetchUpdateAsync();
        if (!cancelled) ota.updateReady();
      } catch (e) {
        console.log('OTA update check failed:', e);
      }
    }

    const sub = AppState.addEventListener('change', (state) => ota.appStateChanged(state));
    const unsubCall = subscribeCall(() => ota.callChanged());

    checkForUpdates();
    return () => {
      cancelled = true;
      sub.remove();
      unsubCall();
    };
  }, [loaded]);

  if (!loaded) {
    return null;
  }

  return (
    <>
      <RouteTracker />
      <RootLayoutNav />
    </>
  );
}

// Screen views for every route change, in a leaf of its own: a pathname read
// in RootLayout re-rendered the whole app shell on every navigation. A screen
// tracked before initAnalytics runs is queued until it does.
function RouteTracker() {
  const pathname = usePathname();
  // Where the app is, for goToTab: code with no hook of its own (a tapped
  // link, a notification) asks lib/tabNavigation which call reaches a tab.
  noteRouteSegments(useSegments());
  useEffect(() => {
    if (STORE_SHOTS) return;
    // The trace listens first so it reads the socket as the return found it.
    startForegroundSyncTrace();
    startForegroundResume();
  }, []);
  useEffect(() => {
    if (pathname) trackScreen(pathname);
    if (PERF_PROBE) setProbeRoute(pathname);
    setForegroundRoute(pathname);
  }, [pathname]);
  return null;
}

export default wrapRoot(RootLayout);

// Navigation chrome (stack headers, back buttons, tab bar) renders outside
// our StyleSheets, so parity with web has to come through the nav theme:
// Solarized surfaces + JetBrains Mono faces. fontWeight stays 'normal' in
// every entry — the face carries the weight (see constants/fonts.ts). Under
// Modern, the look's palette and Instrument Sans.
function solarizedNavTheme(scheme: ColorScheme, look: Look, late: boolean) {
  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  const palette = paletteFor(scheme, look);
  return {
    ...base,
    colors: {
      ...base.colors,
      primary: palette.blue,
      background: palette.bg,
      card: palette.bgAlt,
      text: palette.text,
      border: palette.borderLight,
      notification: palette.red,
    },
    fonts: {
      regular: { fontFamily: uiFace(Mono.regular, late, look), fontWeight: 'normal' },
      medium: { fontFamily: uiFace(Mono.medium, late, look), fontWeight: 'normal' },
      bold: { fontFamily: uiFace(Mono.semiBold, late, look), fontWeight: 'normal' },
      heavy: { fontFamily: uiFace(Mono.bold, late, look), fontWeight: 'normal' },
    },
  } as const;
}

// iOS 26 with react-native-screens 4.16: a tap on the native back button
// disables it until the pop lands, and a pop onto a screen that hides its
// header (a conversation) never turns it back on, so every screen opened from
// a conversation after the first had a dead Back. This back pops from JS,
// which skips that path. Drop it once a binary ships react-native-screens
// 4.17 or later, which removed the disabling.
const IOS_BACK = Platform.OS === 'ios';
function backOptions({ navigation, theme }: { navigation: { goBack: () => void }; theme: { colors: { text: string } } }) {
  if (!IOS_BACK) return {};
  return {
    // The native chevron drew in the text colour where a screen set no tint.
    headerTintColor: theme.colors.text,
    headerLeft: ({ canGoBack, tintColor }: { canGoBack?: boolean; tintColor?: string }) => canGoBack ? (
      <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={8} accessibilityRole="button" accessibilityLabel="Back" testID="header-back" style={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }}>
        <Feather name="chevron-left" size={26} color={tintColor} />
      </TouchableOpacity>
    ) : null,
  };
}

function RootLayoutNav() {
  useServerBootRecovery();
  const scheme = useActiveScheme();
  const look = useActiveLook();
  const locale = useInboxStore((s) => normalizeLocale(s.clientState?.ui?.locale));
  useEffect(() => { setActiveLocale(locale); }, [locale]);
  const lateFaces = useLateFacesLoaded();
  const faces = useFacesVersion();
  const navTheme = useMemo(() => solarizedNavTheme(scheme, look, lateFaces), [scheme, look, lateFaces, faces]);
  const [calls, setCalls] = useState(false);
  useEffect(() => { setCalls(true); }, []);
  return (
    <GestureHandlerRootView style={{ flex: 1 }} onTouchStartCapture={noteTouch} onTouchEndCapture={PERF_PROBE ? probeTouchEnd : undefined}>
      <ConvexProvider client={convex}>
        <ConvexAuthProvider client={convex} storage={secureStorage} storageNamespace={BOOT_SERVER.authNamespace}>
          <AuthProvider>
            <ThemeProvider value={navTheme}>
              <TextSizeProvider>
                <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
                {STORE_SHOTS ? null : <AnalyticsIdentify />}
                <AuthGate>
                  {/* Back is a bare chevron: the tab group has no title, so a labeled
                      back button read "(tabs)" on every pushed screen. */}
                  <Stack screenOptions={(props) => ({ headerBackButtonDisplayMode: 'minimal', ...backOptions(props) })}>
                    {/* Frozen only when two or more screens sit above it (a
                        conversation, then a task): native-stack on Fabric never
                        freezes the screen right below the focused one. Behind a
                        single conversation the inbox is kept quiet by its held
                        placement (hooks/useHeldMemo), not by this. No feeder
                        lives in the tabs (StoreSyncBridge is above). */}
                    <Stack.Screen name="(tabs)" options={TABS_SCREEN_OPTIONS} />
                    <Stack.Screen name="auth/login" options={{ title: 'Login', headerShown: false }} />
                    <Stack.Screen name="auth/signup" options={{ title: 'Sign Up', headerShown: false }} />
                    {/* The session screen draws its own title bar, so the nav
                        header is off from the first frame. reveal=1 is a session
                        the new session sheet just started: pushed with no
                        transition under the sheet, so it is already there when
                        the sheet slides away. */}
                    <Stack.Screen
                      name="session/[id]"
                      options={({ route }) => ({
                        title: 'Conversation',
                        headerShown: false,
                        animation: (() => {
                          const p = route.params as { reveal?: string } | undefined;
                          return p?.reveal ? 'none' : 'default';
                        })(),
                        // A rightward drag on a conversation uncovers the inbox
                        // behind it (components/inbox/ConversationSlideOut), so
                        // the edge swipe is that panel's, not a pop.
                        gestureEnabled: false,
                      })}
                    />
                    <Stack.Screen name="terminal/[id]" options={{ headerShown: false }} />
                    <Stack.Screen name="task/[id]" options={{ title: 'Task' }} />
                    <Stack.Screen name="plan/[id]" options={{ title: 'Plan' }} />
                    <Stack.Screen name="project/[id]" options={{ title: 'Project' }} />
                    <Stack.Screen name="goal/[id]" options={{ title: 'Goal' }} />
                    <Stack.Screen name="priority/[id]" options={{ title: 'Priority' }} />
                    {/* Draws its own header, as the Tasks tab does (components/nav/ScreenHeader). */}
                    <Stack.Screen name="priorities" options={{ title: 'Priorities', headerShown: false }} />
                    <Stack.Screen name="moves" options={{ title: 'Moves' }} />
                    <Stack.Screen name="change/[id]" options={{ title: 'Change' }} />
                    <Stack.Screen name="changes" options={{ title: 'Changes', headerShown: false }} />
                    <Stack.Screen name="picture/[token]" options={{ title: 'Picture' }} />
                    <Stack.Screen name="doc/[id]" options={{ title: 'Doc' }} />
                    <Stack.Screen name="org/index" options={{ title: 'Org' }} />
                    {/* A role's page is the session screen on its standing
                        conversation, which draws its own header. */}
                    <Stack.Screen name="org/[id]/index" options={{ headerShown: false }} />
                    <Stack.Screen name="org/[id]/board" options={{ title: 'Board' }} />
                    <Stack.Screen name="person/[id]" options={{ title: 'Person' }} />
                    {/* Both draw their own header (a back chevron and a title),
                        so the nav header would be a second one stacked on top. */}
                    <Stack.Screen name="record" options={{ headerShown: false }} />
                    <Stack.Screen name="calls" options={{ headerShown: false }} />
                    <Stack.Screen name="recording/[id]" options={{ headerShown: false }} />
                    <Stack.Screen
                      name="call"
                      options={{ presentation: 'fullScreenModal', headerShown: false, animation: 'slide_from_bottom' }}
                    />
                    {/* The call's board, over the call screen (opened from its "more" sheet). */}
                    <Stack.Screen name="call-board" options={{ presentation: 'fullScreenModal', headerShown: false }} />
                  </Stack>
                  <ComposeHost />
                  <UndoBarHost />
                  <PopupHost />
                  <SelectTextHost />
                  <CommentEditorHost />
                  {calls ? (
                    <OverlayErrorBoundary>
                      <Suspense fallback={null}>
                        <CallOverlay />
                        <PhoneAutoScribe />
                      </Suspense>
                    </OverlayErrorBoundary>
                  ) : null}
                  {/* Last, so the lock sits above every host before it. */}
                  <BiometricGate />
                </AuthGate>
              </TextSizeProvider>
            </ThemeProvider>
          </AuthProvider>
        </ConvexAuthProvider>
      </ConvexProvider>
    </GestureHandlerRootView>
  );
}

function AnalyticsIdentify() {
  // The persisted viewer, projected to identity fields so daemon heartbeats on
  // the user doc never re-run this.
  const user = useViewerIdentity();
  const lastId = useRef<string | null>(null);
  const id = user?._id ?? null;
  const hidden = useInboxStore((s) => s.currentUser?.hide_email === true);
  useEffect(() => {
    if (id && `${id}:${hidden}` !== lastId.current) {
      lastId.current = `${id}:${hidden}`;
      identifyUser(id, identifyTraits({ ...user!, hide_email: hidden }));
    } else if (!id && lastId.current) {
      lastId.current = null;
      resetUser();
    }
  }, [id, hidden]);
  return null;
}

function RealAuthGate({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth();
  const segments = useSegments();
  const router = useRouter();

  usePushNotifications();
  useLiveActivity();
  useShareInbox(isAuthenticated);
  usePhoneHandoff(isAuthenticated);
  useServerHealth(isAuthenticated);
  useServerLinkWhileSignedIn(isAuthenticated, isLoading, () => router.push('/servers' as never));

  // The PushKit token often arrives before sign-in on a cold start; publish
  // it once auth is up so invites route through APNs VoIP.
  useEffect(() => {
    notifyCallKitAuth(isAuthenticated);
    if (isAuthenticated) republishVoipToken();
  }, [isAuthenticated]);

  // Deep links route through expo-router itself (app/+native-intent.tsx maps
  // web URL shapes onto screens), so by the time this gate runs, a link-opened
  // app is already ON its destination. All that is left to handle is auth:
  // when a signed-out launch lands on a deep screen, remember it, bounce
  // through login, and restore it on top of the inbox afterwards.
  const pathname = usePathname();
  const pendingDeepLink = useRef<string | null>(null);

  useEffect(() => {
    if (isLoading) return;

    const inAuthGroup = segments[0] === 'auth';

    if (!isAuthenticated && !inAuthGroup) {
      if (pathname && pathname !== '/') pendingDeepLink.current = pathname;
      router.replace('/auth/login');
    } else if (isAuthenticated && inAuthGroup) {
      const target = pendingDeepLink.current;
      pendingDeepLink.current = null;
      router.replace('/');
      if (target) router.push(target as never);
    }
  }, [isAuthenticated, isLoading, segments, pathname]);

  // The store's server feeders, once for the whole app, so every screen
  // reads the same replica. They run from boot
  // (a cached, still-verifying sign-in) and stop only once signed out. The
  // refused-write line runs as long, and starts first: the writes a last run
  // left behind are sent as soon as the bridge has bound the store.
  return (
    <>
      {isAuthenticated || isLoading ? <DispatchFailureNotice /> : null}
      {isAuthenticated || isLoading ? <StoreSyncBridge /> : null}
      {children}
    </>
  );
}

// Store shots mode (lib/storeShots/flag): the store already holds the fixture
// world, so no feeder, push registration or CallKit runs; the Live Activity
// still follows the store, for the Lock Screen shot.
function StoreShotsGate({ children }: { children: React.ReactNode }) {
  useLiveActivity();
  return <>{children}</>;
}

const AuthGate = STORE_SHOTS ? StoreShotsGate : RealAuthGate;
