// The real initAnalytics, with the platform package and the boot server mocked:
// which keys reach the package depends only on the server this run booted on.
import { beforeEach, describe, expect, mock, test } from 'bun:test';

const inits: any[] = [];
const BOOT = { convexUrl: 'https://convex.codecast.sh', readFailed: false };
const regulatedWatchers: ((on: boolean) => void)[] = [];

mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('@platform/analytics/native', () => ({
  initAnalytics: (config: unknown) => inits.push(config),
  posthog: null,
  Sentry: null,
  captureError() {},
  identifyUser() {},
  resetUser() {},
  track() {},
  trackScreen() {},
  wrapRoot: (c: unknown) => c,
}));
mock.module('@codecast/web/store/inboxStore', () => ({ useInboxStore: { getState: () => ({ teams: [] }) } }));
mock.module('@codecast/web/lib/regulatedData', () => ({ watchRegulatedData: (fn: (on: boolean) => void) => regulatedWatchers.push(fn) }));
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
