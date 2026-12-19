import { useState, useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { usePathname, useRouter, useSegments } from 'expo-router';
import { chatPushIsOnScreen } from '@/lib/chatFocus';
import { useNotificationCatchUp } from '@/hooks/useNotificationCatchUp';
import { acceptInvite, declineInvite, joinCall } from '@/lib/calls/callManager';
import { useAuth } from '@/lib/auth';
import { captureError } from '@/lib/analytics';
import { catchUpConversation } from '@/lib/foregroundResume';
import { openAppRoute } from '@/lib/links';
import { setDevicePushToken } from '@/lib/devicePushToken';
import {
  NotificationResponseDeduper,
  canRunNotificationAction,
  isScreenOpen,
  notificationResponseData,
  planNotificationAction,
  type PlannedNotificationAction,
} from '@/lib/notificationResponse';
import {
  CALL_PUSH_ACTION_DECLINE,
  CALL_PUSH_ACTION_JOIN,
  CALL_PUSH_CATEGORY,
  CALL_PUSH_TYPE_RING,
} from '@codecast/shared/contracts';

// Module-level deduper: both iOS (EmitterModule) and Android (NotificationsEmitter)
// store `lastResponse` AND emit `onDidReceiveNotificationResponse` for the same
// tap, and a remount of RealAuthGate re-reads `getLastNotificationResponseAsync`.
// Deduplicating at module scope guarantees one tap never dispatches two
// simultaneous native stack transitions.
const handledResponses = new NotificationResponseDeduper();

// A JS reload (an OTA update applying) forgets the deduper, so the native copy
// of the handled tap goes too, or the reloaded app would open it again. Throws
// on a binary whose native module lacks the call; nothing else depends on it.
function clearNativeLastResponse() {
  try {
    Notifications.clearLastNotificationResponse();
  } catch {}
}

// Dev-only, for simulator e2e harnesses driven over the Hermes inspector: this
// device's Expo push token, without registering it anywhere (simulators never
// register one). Never bundled in release.
if (__DEV__) {
  (globalThis as any).__devExpoPushToken = async () =>
    (await Notifications.getExpoPushTokenAsync({ projectId: Constants.expoConfig?.extra?.eas?.projectId })).data;
}

Notifications.setNotificationHandler({
  // The NEW field names. `shouldShowAlert` is the pre-SDK-53 API: on current
  // expo-notifications it is ignored, which silently disabled every FOREGROUND
  // banner — a chat push while the app was open showed nothing but the badge
  // ("no notifs but saw the red bubble").
  handleNotification: async (notification) => {
    const data = notification?.request?.content?.data as any;
    // A huddle ring reaching a FOREGROUND app is already ringing in-app (the
    // RingBanner + looped ringtone own it) — the push exists for closed apps.
    // This handler only runs in foreground, so suppressing here can never
    // silence a real away-ring.
    if (data?.type === CALL_PUSH_TYPE_RING) {
      return {
        shouldShowBanner: false,
        shouldShowList: false,
        shouldPlaySound: false,
        shouldSetBadge: false,
      };
    }
    // The one silent case: a chat push about the room already on screen. The
    // transcript itself is the notification there — same rule as the web
    // toast tier. Everything else banners and sounds, foreground included.
    const onScreen = chatPushIsOnScreen(data ?? {});
    return {
      shouldShowBanner: !onScreen,
      shouldShowList: !onScreen,
      shouldPlaySound: !onScreen,
      shouldSetBadge: true,
    };
  },
});

if (__DEV__) {
  // Simulator e2e probe: notification permission state + a re-request trigger.
  (global as any).__notif = {
    perms: () => Notifications.getPermissionsAsync(),
    request: () => Notifications.requestPermissionsAsync(),
    presented: () => Notifications.getPresentedNotificationsAsync(),
  };
}

export function usePushNotifications() {
  const [pushToken, setPushToken] = useState<string | null>(null);
  const [notification, setNotification] = useState<Notifications.Notification | null>(null);
  const notificationListener = useRef<Notifications.Subscription | null>(null);
  const responseListener = useRef<Notifications.Subscription | null>(null);
  const storePushToken = useMutation(api.users.storePushToken);
  const router = useRouter();
  const segments = useSegments();
  const pathname = usePathname();
  const { isAuthenticated, isLoading } = useAuth();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    // RN can correct currentState without a change event, and an 'active'
    // event can land between the first render and this subscription.
    setAppActive(AppState.currentState === 'active');
    return () => sub.remove();
  }, []);

  // Everything that arrives here is accounted for against the backend's push
  // ring, so a phone that was offline can ask for the rest.
  const { recordLivePush } = useNotificationCatchUp();
  const recordRef = useRef(recordLivePush);
  recordRef.current = recordLivePush;

  // The router has resolved a screen. (expo-router itself queues a push made
  // before its navigator is ready, so this is not what keeps a cold start safe.)
  const navReady = segments.length > 0;
  const inAuthGroup = segments[0] === 'auth';

  const envRef = useRef({
    router,
    pathname,
    navReady,
    appActive,
    isAuthenticated,
    isLoading,
    inAuthGroup,
  });
  envRef.current = {
    router,
    pathname,
    navReady,
    appActive,
    isAuthenticated,
    isLoading,
    inAuthGroup,
  };

  // Every notification tap is buffered here until the router has a screen,
  // the app is back in the foreground (`active`), and sign-in has settled, so
  // a tap never navigates while UIKit is still bringing the app up from the
  // lock screen or while RealAuthGate is redirecting to or from the login
  // screen. A call ring additionally waits for auth (its answer is a mutation)
  // and is dropped after its 45 s TTL.
  const pendingRef = useRef<{ plan: PlannedNotificationAction; receivedAt: number } | null>(null);
  const [pendingTick, setPendingTick] = useState(0);

  const executePlan = (plan: PlannedNotificationAction) => {
    const { router: currentRouter, pathname: currentPathname } = envRef.current;
    // The tapped screen is already open: opening it again would stack a copy.
    const open = (route: string) => {
      if (!isScreenOpen(route, currentPathname)) openAppRoute(currentRouter, route);
    };
    try {
      if (plan.kind === 'huddle_decline') {
        void declineInvite(plan.inviteId);
        return;
      }
      if (plan.kind === 'huddle_join') {
        void acceptInvite(plan.inviteId, plan.roomKey);
        open('/call');
        return;
      }
      if (plan.kind === 'guest_waiting') {
        void joinCall(plan.roomKey);
        open('/call');
        return;
      }
      open(plan.route);
    } catch (err) {
      captureError(err instanceof Error ? err : new Error(String(err)), {
        where: 'usePushNotifications.executePlan',
        kind: plan.kind,
        route: plan.kind === 'route' ? plan.route : undefined,
      });
    }
  };

  useEffect(() => {
    // The waiting tap when it may run now; null while it waits, and once it
    // has expired (it is dropped then).
    const runnable = () => {
      const entry = pendingRef.current;
      if (!entry) return null;
      const env = envRef.current;
      const verdict = canRunNotificationAction(entry.plan, {
        now: Date.now(),
        receivedAt: entry.receivedAt,
        navReady: env.navReady,
        appActive: env.appActive,
        isAuthenticated: env.isAuthenticated,
        isLoading: env.isLoading,
        inAuthGroup: env.inAuthGroup,
      });
      if (verdict === 'drop') pendingRef.current = null;
      return verdict === 'run' ? entry : null;
    };
    const run = (entry: { plan: PlannedNotificationAction }) => {
      pendingRef.current = null;
      executePlan(entry.plan);
    };

    const entry = runnable();
    if (!entry) return;
    // A lock-screen Decline opens nothing, so it runs at once, in the background.
    if (!entry.plan.requiresForeground) {
      run(entry);
      return;
    }
    // Navigation waits one more frame, so the screen the app came back to
    // has finished committing before another is pushed over it.
    let cancelled = false;
    const raf = requestAnimationFrame(() => {
      if (cancelled) return;
      const live = runnable();
      if (live) run(live);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [pendingTick, navReady, appActive, isAuthenticated, isLoading, inAuthGroup]);

  // The system issues the token once per launch, usually before Convex auth is
  // up, and storePushToken refuses an unauthenticated call. So the token waits
  // in state and is stored whenever both exist: at a cold launch once the
  // session is read, and again after every sign-in (as the VoIP token is
  // republished on auth in app/_layout).
  useEffect(() => {
    if (!isAuthenticated || !pushToken) return;
    storePushToken({ push_token: pushToken }).catch((error) => {
      console.error('Failed to store push token:', error);
    });
  }, [isAuthenticated, pushToken]);

  useEffect(() => {
    registerForPushNotificationsAsync()
      .then((token) => {
        if (!token) return;
        setDevicePushToken(token);
        setPushToken(token);
      })
      .catch((error) => console.error('Failed to get push token:', error));

    const handleNotificationResponse = (response: Notifications.NotificationResponse) => {
      try {
        if (!response || !handledResponses.claim(response)) return;
        clearNativeLastResponse();
        const data = notificationResponseData(response);
        // A tap is proof of delivery even when the app never saw the arrival —
        // the cold-start path is exactly the case the replay must not repeat.
        recordRef.current(data);
        const plan = planNotificationAction(response);
        if (plan.kind === 'route' && plan.conversationId) {
          // Its new rows start over HTTPS now, beside the socket's reconnect.
          void catchUpConversation(plan.conversationId);
        }
        pendingRef.current = { plan, receivedAt: Date.now() };
        setPendingTick((n) => n + 1);
      } catch (err) {
        captureError(err instanceof Error ? err : new Error(String(err)), {
          where: 'usePushNotifications.handleNotificationResponse',
        });
      }
    };

    // Cold-start tap: when the app is fully killed and a notification launches it,
    // the launching response is read here; `handledResponses` deduplicates if
    // the live listener also received the same response.
    Notifications.getLastNotificationResponseAsync()
      .then((last) => {
        if (last) handleNotificationResponse(last);
      })
      .catch(() => {});

    notificationListener.current = Notifications.addNotificationReceivedListener((incoming) => {
      try {
        setNotification(incoming);
        const data = (incoming as any)?.request?.content?.data;
        if (data && typeof data === 'object') recordRef.current(data);
      } catch {}
    });

    responseListener.current = Notifications.addNotificationResponseReceivedListener(handleNotificationResponse);

    return () => {
      // Subscription.remove() is the whole API now; the old module-level
      // removeNotificationSubscription no longer exists.
      notificationListener.current?.remove();
      responseListener.current?.remove();
    };
  }, []);

  return {
    pushToken,
    notification,
  };
}

async function registerForPushNotificationsAsync() {
  let token;

  // Actionable ring: the server's huddle push carries categoryId
  // "huddle_ring"; these buttons render on the banner / long-press. Join
  // foregrounds into the call; Decline answers from the lock screen.
  await Notifications.setNotificationCategoryAsync(CALL_PUSH_CATEGORY, [
    {
      identifier: CALL_PUSH_ACTION_JOIN,
      buttonTitle: 'Join',
      options: { opensAppToForeground: true },
    },
    {
      identifier: CALL_PUSH_ACTION_DECLINE,
      buttonTitle: 'Decline',
      options: { opensAppToForeground: false },
    },
  ]).catch(() => {});

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('default', {
      name: 'default',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: '#FF231F7C',
    });
    // Chat rides its own channel: the server tags chat pushes with
    // channelId "chat", so people can tune (or silence) chat separately from
    // session alerts in Android's own settings — and a custom sound can bind
    // here once a native build ships the asset.
    await Notifications.setNotificationChannelAsync('chat', {
      name: 'Team chat',
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 180, 120, 180],
      lightColor: '#2aa19899',
    });
  }

  // Permission is requested everywhere (the simulator can receive
  // simctl-pushed notifications for testing); only the Expo push TOKEN needs
  // real hardware.
  const { status: existingStatus } = await Notifications.getPermissionsAsync();
  let finalStatus = existingStatus;
  if (existingStatus !== 'granted') {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }
  if (finalStatus !== 'granted') {
    console.log('Failed to get push token for push notification!');
    return;
  }
  if (Device.isDevice) {
    token = (await Notifications.getExpoPushTokenAsync({
      projectId: Constants.expoConfig?.extra?.eas?.projectId,
    })).data;
  } else {
    console.log('Must use physical device for Push Notifications');
  }

  return token;
}
