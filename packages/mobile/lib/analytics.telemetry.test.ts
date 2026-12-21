// The real initAnalytics, with the platform package and the boot server mocked:
// which keys reach the package depends only on the server this run booted on.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { teamsHoldRegulatedData } from '@codecast/shared/contracts';

const inits: any[] = [];
const BOOT = { convexUrl: 'https://convex.codecast.sh', readFailed: false };
const regulatedWatchers: ((on: boolean) => void)[] = [];
const optOutWatchers: ((on: boolean) => void)[] = [];
const KNOWN_TEAMS = [{ _id: 't1' }];
const REGULATED_TEAMS = [{ _id: 't1', policy: { regulated_data: true } }];
// `stored` is the opt-out in PostHog's own storage. Like the real SDK it loads asynchronously:
// until ready() settles, `optedOut` reads false whatever is stored. reset() clears it.
const phone = {
  marker: false, written: [] as boolean[], optedOutCalls: 0, closeCalls: 0, optInCalls: 0, stopRecordingCalls: 0, resetCalls: 0,
  stored: false, loaded: true, holdStorage: false, releaseStorage: () => {}, teams: KNOWN_TEAMS as any[], user: null as any,
  stopRecordingRejects: false,
};

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
const client = {
  optOut: async () => { phone.optedOutCalls++; phone.stored = true; },
  optIn: async () => { phone.optInCalls++; phone.stored = false; },
  get optedOut() { return phone.loaded && phone.stored; },
  ready: () => {
    if (!phone.holdStorage) return Promise.resolve();
    phone.loaded = false;
    return new Promise<void>((resolve) => { phone.releaseStorage = () => { phone.loaded = true; resolve(); }; });
  },
  stopSessionRecording: () => {
    phone.stopRecordingCalls++;
    return phone.stopRecordingRejects ? Promise.reject(new Error('no recorder')) : Promise.resolve();
  },
  reset: () => { phone.resetCalls++; phone.stored = false; },
};
mock.module('@platform/analytics/native', () => ({
  initAnalytics: (config: unknown) => inits.push(config),
  posthog: client,
  Sentry: { close: () => void phone.closeCalls++ },
  captureError() {},
  identifyUser() {},
  resetUser: () => { client.reset(); },
  track() {},
  trackScreen() {},
  wrapRoot: (c: unknown) => c,
}));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({ teams: phone.teams, currentUser: phone.user }) } }));
// Like the real watcher: it answers at once when the teams are known, and later calls come from the test.
mock.module('@codecast/web/lib/regulatedData', () => ({
  watchRegulatedData: (fn: (on: boolean) => void) => {
    regulatedWatchers.push(fn);
    const on = teamsHoldRegulatedData(phone.teams as any);
    if (on !== null) fn(on);
  },
}));
mock.module('@codecast/web/lib/telemetryOptOutWatch', () => ({ watchTelemetryOptOut: (fn: (on: boolean) => void) => optOutWatchers.push(fn) }));
mock.module('./telemetryOptOut', () => ({
  readTelemetryOptOutMarker: () => phone.marker,
  writeTelemetryOptOutMarker: (on: boolean) => phone.written.push(on),
}));
mock.module('./serverConfig', () => ({ BOOT_SERVER: BOOT }));

process.env.EXPO_PUBLIC_POSTHOG_KEY = 'test-posthog-key';
process.env.EXPO_PUBLIC_POSTHOG_HOST = 'https://ph.example.test';
process.env.EXPO_PUBLIC_SENTRY_DSN = 'https://test@sentry.example.test/1';
(globalThis as any).__DEV__ = false;

const { initAnalytics, resetUser } = await import('./analytics');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function bootOn(convexUrl: string, readFailed = false) {
  BOOT.convexUrl = convexUrl;
  BOOT.readFailed = readFailed;
  initAnalytics();
  return inits[inits.length - 1];
}

beforeEach(() => {
  inits.length = 0;
  regulatedWatchers.length = 0;
  optOutWatchers.length = 0;
  Object.assign(phone, {
    marker: false, written: [], optedOutCalls: 0, closeCalls: 0, optInCalls: 0, stopRecordingCalls: 0, resetCalls: 0,
    stored: false, loaded: true, holdStorage: false, releaseStorage: () => {}, teams: KNOWN_TEAMS, user: null, stopRecordingRejects: false,
  });
});

describe('initAnalytics on the active server', () => {
  test('codecast.sh hands the build keys to the package', () => {
    const config = bootOn('https://convex.codecast.sh');
    expect(config.posthogKey).toBe('test-posthog-key');
    expect(config.sentryDsn).toBe('https://test@sentry.example.test/1');
  });

  test('a self-hosted server hands over no key and no DSN', () => {
    const config = bootOn('https://my-own.convex.cloud');
    expect(config.posthogKey).toBeUndefined();
    expect(config.sentryDsn).toBeUndefined();
    expect(inits).toHaveLength(1);
  });

  test('a server address that cannot be parsed starts nothing', () => {
    const config = bootOn('garbage');
    expect(config.posthogKey).toBeUndefined();
    expect(config.sentryDsn).toBeUndefined();
  });

  test('an unreadable keychain starts nothing, even on the fallback server', () => {
    const config = bootOn('https://convex.codecast.sh', true);
    expect(config.posthogKey).toBeUndefined();
    expect(config.sentryDsn).toBeUndefined();
  });

  test('the regulated-data watcher is still installed on every server', () => {
    bootOn('https://my-own.convex.cloud');
    bootOn('https://convex.codecast.sh');
    expect(regulatedWatchers).toHaveLength(2);
  });
});

describe('the person\'s telemetry opt-out', () => {
  test('the copy kept for the cold start hands over no key, no DSN and an opted-out package, even on codecast.sh', () => {
    phone.marker = true;
    const config = bootOn('https://convex.codecast.sh');
    expect(config.posthogKey).toBeUndefined();
    expect(config.sentryDsn).toBeUndefined();
    expect(config.optedOut).toBe(true);
  });

  test('with the flag off the keys are handed over and the package is not opted out', () => {
    const config = bootOn('https://convex.codecast.sh');
    expect(config.posthogKey).toBe('test-posthog-key');
    expect(config.sentryDsn).toBe('https://test@sentry.example.test/1');
    expect(config.optedOut).toBeUndefined();
  });

  test('turning it on mid-session keeps the copy and stops PostHog and Sentry', () => {
    bootOn('https://convex.codecast.sh');
    optOutWatchers[0](true);
    expect(phone.written).toEqual([true]);
    expect(phone.optedOutCalls).toBe(1);
    expect(phone.closeCalls).toBe(1);
  });

  test('turning it off keeps the copy and stops nothing', () => {
    bootOn('https://convex.codecast.sh');
    optOutWatchers[0](false);
    expect(phone.written).toEqual([false]);
    expect(phone.optedOutCalls).toBe(0);
    expect(phone.closeCalls).toBe(0);
  });

  test('turning it on mid-session also stops the session recording, and a recorder that rejects is not fatal', async () => {
    phone.stopRecordingRejects = true;
    bootOn('https://convex.codecast.sh');
    optOutWatchers[0](true);
    await flush();
    expect(phone.stopRecordingCalls).toBe(1);
    expect(phone.optedOutCalls).toBe(1);
    expect(phone.closeCalls).toBe(1);
  });

  test('a boot with the flag on does not lift it', async () => {
    phone.marker = true;
    phone.stored = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    expect(phone.optInCalls).toBe(0);
  });
});

describe('lifting the opt-out PostHog kept from an earlier run', () => {
  test('a boot with the flag off and the teams known lifts it', async () => {
    phone.stored = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    expect(phone.optInCalls).toBe(1);
    expect(phone.stored).toBe(false);
  });

  test('late storage: the saved opt-out loads after the boot tick and is still lifted once it has', async () => {
    phone.stored = true;
    phone.holdStorage = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    // Storage has not loaded: optedOut reads false here, so a synchronous check would skip optIn.
    expect(phone.optInCalls).toBe(0);
    phone.releaseStorage();
    await flush();
    expect(phone.optInCalls).toBe(1);
    expect(phone.stored).toBe(false);
  });

  test('late storage with an opt-out that arrives while it loads stays opted out', async () => {
    phone.stored = true;
    phone.holdStorage = true;
    bootOn('https://convex.codecast.sh');
    optOutWatchers[0](true);
    phone.releaseStorage();
    await flush();
    expect(phone.optInCalls).toBe(0);
  });

  test('late storage with the person\'s opt-out on the user row stays opted out', async () => {
    phone.stored = true;
    phone.holdStorage = true;
    bootOn('https://convex.codecast.sh');
    phone.user = { telemetry_opt_out: true };
    phone.releaseStorage();
    await flush();
    expect(phone.optInCalls).toBe(0);
  });

  test('unknown teams (the list is not loaded yet) do not lift it', async () => {
    phone.teams = [];
    phone.stored = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    expect(phone.optInCalls).toBe(0);
    expect(phone.stored).toBe(true);
  });

  test('late teams: the list arrives after initAnalytics and the stored opt-out is lifted then', async () => {
    phone.teams = [];
    phone.stored = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    expect(phone.optInCalls).toBe(0);
    phone.teams = KNOWN_TEAMS;
    regulatedWatchers[0](false);
    await flush();
    expect(phone.optInCalls).toBe(1);
    expect(phone.stored).toBe(false);
  });

  test('late teams with the person\'s opt-out kept on the phone stay opted out', async () => {
    phone.teams = [];
    phone.stored = true;
    phone.user = { telemetry_opt_out: true };
    bootOn('https://convex.codecast.sh');
    phone.teams = KNOWN_TEAMS;
    regulatedWatchers[0](false);
    await flush();
    expect(phone.optInCalls).toBe(0);
  });

  test('teams that hold regulated data do not lift it', async () => {
    phone.teams = REGULATED_TEAMS;
    phone.stored = true;
    bootOn('https://convex.codecast.sh');
    await flush();
    expect(phone.optInCalls).toBe(0);
    expect(inits[0].optedOut).toBe(true);
  });

  test('regulated data that arrives while storage loads is not lifted either', async () => {
    phone.stored = true;
    phone.holdStorage = true;
    bootOn('https://convex.codecast.sh');
    phone.teams = REGULATED_TEAMS;
    regulatedWatchers[0](true);
    phone.releaseStorage();
    await flush();
    expect(phone.optInCalls).toBe(0);
  });

  test('a self-hosted server never lifts anything', async () => {
    phone.stored = true;
    bootOn('https://my-own.convex.cloud');
    await flush();
    expect(phone.optInCalls).toBe(0);
  });
});

describe('signing out on a quiet phone', () => {
  test('a mid-session opt-out survives resetUser: reset clears the stored opt-out and it goes back on', async () => {
    bootOn('https://convex.codecast.sh');
    optOutWatchers[0](true);
    expect(phone.stored).toBe(true);
    resetUser();
    await flush();
    expect(phone.resetCalls).toBe(1);
    expect(phone.stored).toBe(true);
    expect(phone.optedOutCalls).toBe(2);
  });

  test('regulated data learned mid-session survives resetUser the same way', async () => {
    bootOn('https://convex.codecast.sh');
    regulatedWatchers[0](true);
    resetUser();
    await flush();
    expect(phone.stored).toBe(true);
  });

  test('a phone that is not quiet signs out as before: reset runs and nothing opts out', async () => {
    bootOn('https://convex.codecast.sh');
    resetUser();
    await flush();
    expect(phone.resetCalls).toBe(1);
    expect(phone.optedOutCalls).toBe(0);
    expect(phone.stored).toBe(false);
  });
});
