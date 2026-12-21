// The real initAnalytics, with the platform package and the boot server mocked:
// which keys reach the package depends only on the server this run booted on.
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const inits: any[] = [];
const BOOT = { convexUrl: 'https://convex.codecast.sh', readFailed: false };
const regulatedWatchers: ((on: boolean) => void)[] = [];
const optOutWatchers: ((on: boolean) => void)[] = [];
const phone = { marker: false, written: [] as boolean[], optedOutCalls: 0, closeCalls: 0, optInCalls: 0, clientOptedOut: false };

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('@platform/analytics/native', () => ({
  initAnalytics: (config: unknown) => inits.push(config),
  posthog: {
    optOut: () => void phone.optedOutCalls++,
    optIn: () => void phone.optInCalls++,
    get optedOut() { return phone.clientOptedOut; },
  },
  Sentry: { close: () => void phone.closeCalls++ },
  captureError() {},
  identifyUser() {},
  resetUser() {},
  track() {},
  trackScreen() {},
  wrapRoot: (c: unknown) => c,
}));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({ teams: [] }) } }));
mock.module('@codecast/web/lib/regulatedData', () => ({ watchRegulatedData: (fn: (on: boolean) => void) => regulatedWatchers.push(fn) }));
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

const { initAnalytics } = await import('./analytics');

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
  Object.assign(phone, { marker: false, written: [], optedOutCalls: 0, closeCalls: 0, optInCalls: 0, clientOptedOut: false });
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

  test('a boot with the flag off lifts the opt-out PostHog kept from an earlier run', () => {
    phone.clientOptedOut = true;
    bootOn('https://convex.codecast.sh');
    expect(phone.optInCalls).toBe(1);
  });

  test('a boot with the flag on does not lift it', () => {
    phone.marker = true;
    phone.clientOptedOut = true;
    bootOn('https://convex.codecast.sh');
    expect(phone.optInCalls).toBe(0);
  });
});
