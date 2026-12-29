// What a refused write's report sends, from the real store failure to the bytes: Sentry's own core and its console
// breadcrumbs, over a transport that keeps every envelope. Only the native module (@sentry/react-native) is stood in.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';

const fromSentry = createRequire(realpathSync(require.resolve('@sentry/react-native/package.json')));
const core = fromSentry('@sentry/core');
const browser = fromSentry('@sentry/browser');

const sent: string[] = [];
/** The phone's native side adds its own copy of the same lines to each event, after the scope's. */
const nativeCopy = {
  name: 'DeviceContext',
  processEvent: (event: any) => ({
    ...event,
    breadcrumbs: [...(event.breadcrumbs ?? []), { category: 'console', message: TYPED }, { category: 'navigation', message: 'native step' }],
  }),
};
mock.module('react-native', () => ({ Platform: { OS: 'ios' } }));
mock.module('./telemetryOptOut', () => ({ readTelemetryOptOutMarker: () => false, writeTelemetryOptOutMarker() {} }));
mock.module('./serverConfig', () => ({ BOOT_SERVER: { convexUrl: 'https://convex.codecast.sh', readFailed: false } }));
mock.module('posthog-react-native', () => ({ default: class {} }));
mock.module('@sentry/react-native', () => ({
  ...core,
  init: (options: any) => core.initAndBind(browser.BrowserClient, {
    ...options,
    integrations: [browser.breadcrumbsIntegration({ console: true, dom: false, fetch: false, history: false, xhr: false, sentry: false }), nativeCopy],
    stackParser: () => [],
    transport: () => ({
      send: async (envelope: unknown) => { sent.push(JSON.stringify(envelope)); return {}; },
      flush: async () => true,
    }),
  }),
}));

const TYPED = 'words the person typed';
const { initAnalytics, _resetForTests } = await import('@platform/analytics/native');
const { captureError, Sentry } = await import('./analytics');
const { captureWithoutConsole } = await import('./captureWithoutConsole');
const { applyDispatchFailure } = await import('@codecast/web/lib/dispatchBinding');

const realError = console.error;
/** A refusal as the server words it, with the person's own text in it. */
const refuse = () => applyDispatchFailure('renameSession', new Error(`Uncaught Error: Title is taken: ${TYPED}`), ['a', TYPED]);
const flushed = async () => { await Sentry!.flush(1000); return sent.filter((e) => e.includes('"exception"')); };

beforeEach(() => {
  _resetForTests();
  sent.length = 0;
  console.error = () => {};
  initAnalytics({ sentryDsn: 'https://test@sentry.example.test/1', environment: 'production', platform: 'mobile' } as any);
  core.getIsolationScope().clear();
});
afterAll(() => { console.error = realError; });

describe('the report of a refused write', () => {
  test('carries no console line, so none of the refusal\'s own words, and keeps the other steps', async () => {
    core.addBreadcrumb({ category: 'navigation', message: 'opened the inbox' });
    refuse();
    captureWithoutConsole(new Error('dispatch failed: renameSession'), { dispatch_action: 'renameSession' });
    const events = await flushed();
    expect(events).toHaveLength(1);
    expect(events[0]).toContain('dispatch failed: renameSession');
    expect(events[0]).toContain('opened the inbox');
    expect(events[0]).toContain('native step');
    expect(events[0]).not.toContain(TYPED);
    expect(events[0]).not.toContain('"category":"console"');
  });

  test('an ordinary report does carry them, before it and after it', async () => {
    refuse();
    captureError(new Error('before'));
    captureWithoutConsole(new Error('between'));
    captureError(new Error('after'));
    const events = await flushed();
    expect(events.map((e) => e.includes(TYPED))).toEqual([true, false, true]);
  });
});
