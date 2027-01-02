import { useState, useEffect, useRef } from 'react';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useRouter } from 'expo-router';
import { chatPushIsOnScreen } from '@/lib/chatFocus';
import { useNotificationCatchUp } from '@/hooks/useNotificationCatchUp';
import { acceptInvite, declineInvite, joinCall } from '@/lib/calls/callManager';
import { useAuth } from '@/lib/auth';
import { catchUpConversation } from '@/lib/foregroundResume';
import { openAppRoute } from '@/lib/links';
import { mobileNotificationRoute } from '@/lib/linkRoutes';
import { goToTab } from '@/lib/tabNavigation';
import { setDevicePushToken } from '@/lib/devicePushToken';
import { BOOT_SERVER, DEFAULT_CONVEX_URL, otherServerSignedIn, readServerList } from '@/lib/serverConfig';
import { refreshServerStamps, switchServer } from '@/lib/serverSwitch';
import { activeStamp, knownServers, pushServerTarget, stampsUnreported, type PushServerTarget } from '@/lib/pushServer';
import { showNotice } from '@/lib/undoBar';
import { holdPushPick } from '@/lib/pushPick';
import { stashPendingTap, takePendingTap, tapAlreadyHandled } from '@/lib/pendingPushTap';
import {
  CALL_PUSH_ACTION_DECLINE,
  CALL_PUSH_ACTION_JOIN,
  CALL_GUEST_WAITING_PUSH_TYPE,
  CALL_PUSH_CATEGORY,
  CALL_PUSH_TYPE_MISSED,
  CALL_PUSH_TYPE_RING,
  parseCallRingPush,
  parseRecordingSummaryPush,
} from '@codecast/shared/contracts';
import { DECISION_PUSH_CATEGORIES, decisionPushPick, parseDecisionPushAnswer } from '@codecast/shared/contracts/decisionPush';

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

/** Which server a push belongs to, against the servers this phone knows now. */
function serverOf(data: unknown): PushServerTarget {
  const stamp = (data as { server?: unknown } | null | undefined)?.server;
  return pushServerTarget(stamp, knownServers(readServerList(), DEFAULT_CONVEX_URL), BOOT_SERVER.convexUrl, otherServerSignedIn());
}

export function usePushNotifications() {
  const [pushToken, setPushToken] = useState<string | null>(null);
  const [notification, setNotification] = useState<Notifications.Notification | null>(null);
  const notificationListener = useRef<Notifications.Subscription | null>(null);
  const responseListener = useRef<Notifications.Subscription | null>(null);
  const storePushToken = useMutation(api.users.storePushToken);
  const router = useRouter();
  const { isAuthenticated } = useAuth();
  // Everything that arrives here is accounted for against the backend's push
  // ring, so a phone that was offline can ask for the rest.
  const { recordLivePush } = useNotificationCatchUp();
  const recordRef = useRef(recordLivePush);
  recordRef.current = recordLivePush;
  // Cold-start ring answers race Convex auth: on a killed app the mount effect
  // (and the launching notification response) runs BEFORE ConvexAuthProvider
  // has read the token from SecureStore, so respondInvite would go out
  // unauthenticated, throw, and land the user on an error stage. Buffer any
  // huddle response until isAuthenticated flips true; everything else routes
  // immediately (a screen push needs no mutation). The 45s TTL bounds staleness.
  const authedRef = useRef(isAuthenticated);
  authedRef.current = isAuthenticated;
  const pendingHuddle = useRef<Notifications.NotificationResponse | null>(null);
  const handleRef = useRef<(r: Notifications.NotificationResponse, opts?: { retried?: boolean; finishing?: boolean }) => void>(() => {});
  useEffect(() => {
    if (isAuthenticated && pendingHuddle.current) {
      const r = pendingHuddle.current;
      pendingHuddle.current = null;
      handleRef.current(r);
    }
  }, [isAuthenticated]);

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

    const handleNotificationResponse = (response: Notifications.NotificationResponse, opts: { retried?: boolean; finishing?: boolean } = {}) => {
      const data = response.notification.request.content.data;
      // The tap a server switch already opened after its restart, delivered
      // again. The one that opens it (`finishing`) is the stashed tap itself,
      // which takePendingTap has just marked as handled.
      if (!opts.finishing && tapAlreadyHandled(response.notification.request.identifier)) return;
      // A push from another server the phone is signed in to: switch to it and
      // finish the tap there once the app is back. It belongs to that server,
      // so nothing here (catch-up record, routing) acts on it.
      const target = serverOf(data);
      if (target.kind === 'unknown') {
        // A server that has not said who it is yet may own it: ask once and decide again.
        if (!opts.retried && stampsUnreported(knownServers(readServerList(), DEFAULT_CONVEX_URL), BOOT_SERVER.convexUrl)) {
          void refreshServerStamps().then(() => handleNotificationResponse(response, { ...opts, retried: true }));
          return;
        }
        // Its ids mean nothing on the server the app is on: open nothing.
        showNotice(`That notification is from ${target.host}, which this phone does not know`);
        return;
      }
      if (target.kind === 'unstamped') {
        // An older server sends no stamp, and another server holds a session too: its ids may be either's.
        showNotice('That notification does not say which server it is from');
        return;
      }
      if (target.kind === 'ambiguous') {
        // Two servers go by this stamp: its ids may belong to either, so open nothing.
        showNotice(`That notification could be from more than one server (${target.host})`);
        return;
      }
      if (target.kind === 'switch') {
        stashPendingTap({
          id: response.notification.request.identifier,
          server: String(data.server).toLowerCase(),
          at: Date.now(),
          actionIdentifier: response.actionIdentifier,
          data: data as Record<string, unknown>,
        });
        void switchServer(target.isDefault ? null : target.url, target.webOrigin);
        return;
      }
      // A tap is proof of delivery even when the app never saw the arrival —
      // the cold-start path is exactly the case the replay must not repeat.
      recordRef.current(data);
      const ringPush = parseCallRingPush(data);
      if (ringPush && !authedRef.current) {
        pendingHuddle.current = response;
        return;
      }
      if (ringPush) {
        // Join is both the action button and the default tap; Decline settles
        // the invite without opening the app (best effort — a killed app
        // processes it on next launch, and the 45s TTL covers the gap).
        if (response.actionIdentifier === CALL_PUSH_ACTION_DECLINE) {
          void declineInvite(ringPush.invite_id);
        } else {
          void acceptInvite(ringPush.invite_id, ringPush.room_key);
          router.push('/call');
        }
        return;
      }
      const recordingPush = parseRecordingSummaryPush(data);
      if (recordingPush) {
        // The one push whose whole point is that nobody was looking at the
        // app when the work finished: the recording was stopped minutes ago
        // and the words arrived since. Open it.
        router.push({
          pathname: '/recording/[id]',
          params: { id: recordingPush.recordingId },
        } as never);
        return;
      }
      if (data.type === CALL_GUEST_WAITING_PUSH_TYPE && typeof data.room_key === 'string') {
        // Somebody on a guest link is at the door of a room nobody is in:
        // the push exists so its creator walks in and lets them in. Joining
        // is the answer (the door is in the call screen).
        void joinCall(data.room_key);
        router.push('/call');
        return;
      }
      if (data.type === CALL_PUSH_TYPE_MISSED) {
        // Ring back from the missed-call notification: land on the Chat tab
        // where the huddle affordances live.
        goToTab(router, '/(tabs)/chat');
        return;
      }
      if (data.type === 'aggregate') {
        // A batched push ("12 notifications") has no single place to open —
        // land on the list that itemizes them.
        goToTab(router, '/(tabs)/notifications');
        return;
      }
      if (data.conversationId) {
        // Its new rows start over HTTPS now, beside the socket's reconnect.
        void catchUpConversation(String(data.conversationId));
      }
      if (data.channelId && data.threadRootId) {
        // A thread reply's words live in the thread, so that is where the tap lands.
        const m = data.messageId ? { m: String(data.messageId) } : {};
        router.push({
          pathname: '/chat/thread/[id]',
          params: { id: String(data.threadRootId), channel: String(data.channelId), ...m },
        } as never);
        return;
      }
      // A number pressed on a decision's push: the card opens as on a tap, and answers with it (usePushPickAnswer).
      const answerable = parseDecisionPushAnswer(data);
      const index = answerable && decisionPushPick(response.actionIdentifier, answerable);
      if (answerable && index !== null) holdPushPick({ ...answerable, index });
      // Every other push opens the same screen its row in the bell list does.
      const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
      openAppRoute(router, mobileNotificationRoute({
        link: str(data.link) ?? str(data.url),
        entity_type: str(data.entity_type),
        entity_id: str(data.entity_id),
        chat_message_id: str(data.messageId),
        conversation_id: str(data.conversationId),
      }));
    };

    handleRef.current = handleNotificationResponse;
    // Cold-start tap: when the app is fully killed and a notification launches it,
    // the launching response is delivered here, not through the live listener below.
    let handledColdStart = false;
    Notifications.getLastNotificationResponseAsync()
      .then((last) => {
        if (last && !handledColdStart) {
          handledColdStart = true;
          handleNotificationResponse(last);
        }
      })
      .catch(() => {});

    notificationListener.current = Notifications.addNotificationReceivedListener((notification) => {
      setNotification(notification);
      // Another server's push is not in this server's catch-up ring: counting
      // it would move this server's watermark past rows it never delivered.
      if (serverOf(notification.request.content.data).kind !== 'here') return;
      recordRef.current(notification.request.content.data);
    });

    responseListener.current = Notifications.addNotificationResponseReceivedListener((r) => handleNotificationResponse(r));

    return () => {
      // Subscription.remove() is the whole API now; the old module-level
      // removeNotificationSubscription no longer exists.
      notificationListener.current?.remove();
      responseListener.current?.remove();
    };
  }, []);

  // The tap a switch to this server was made for (above): finished once the
  // app is back on the server it named and signed in to it.
  useEffect(() => {
    if (!isAuthenticated) return;
    const tap = takePendingTap(activeStamp(readServerList(), DEFAULT_CONVEX_URL, BOOT_SERVER.convexUrl));
    if (!tap) return;
    handleRef.current({
      actionIdentifier: tap.actionIdentifier,
      notification: { request: { identifier: tap.id, content: { data: tap.data } } },
    } as unknown as Notifications.NotificationResponse, { finishing: true });
  }, [isAuthenticated]);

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

  // A decision's push lists its options by number; these are the numbers. Each
  // opens the app: iOS hands a background press to nobody when the app is
  // closed, and an answer must not be lost without a word.
  for (const { id, actions } of DECISION_PUSH_CATEGORIES) {
    await Notifications.setNotificationCategoryAsync(id, actions.map((a) => ({
      identifier: a.id,
      buttonTitle: a.label,
      options: { opensAppToForeground: true, isAuthenticationRequired: true },
    }))).catch(() => {});
  }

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
