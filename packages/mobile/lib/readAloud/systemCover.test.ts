// The in-app browser and the system share sheet are drawn by the system over the whole screen, hiding the Stop pill: the function
// that opens each stops the voice, through the binding the conversation screen made (lib/readAloud/cover).
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';

const log: string[] = [];
mock.module('react-native', () => ({
  Linking: { openURL: async () => {} },
  Platform: { OS: 'ios' },
  Share: { share: async () => (log.push('share sheet'), { action: 'sharedAction' }) },
}));
mock.module('expo-web-browser', () => ({
  openBrowserAsync: async () => (log.push('browser'), { type: 'dismiss' }),
  WebBrowserPresentationStyle: { PAGE_SHEET: 'pageSheet' },
}));
mock.module('expo-router', () => ({ router: {} }));
// links.ts passes all of these on, so each has to be there.
mock.module('@/lib/linkRoutes', () => ({
  mobileRouteForUrl: () => null,
  mobileEntityRoute: () => null,
  shortenUrl: (url: string) => url,
  trimUrlTail: (url: string) => url,
  urlPattern: () => /x^/g,
  URL_SOURCE: 'x^',
  MOBILE_ENTITY_ROUTE: {},
}));
mock.module('@/lib/tabNavigation', () => ({ goToTab: () => {}, isTabAddress: () => false }));
mock.module('@/constants/Theme', () => ({ Theme: { blue: '#00f', bg: '#fff' } }));
mock.module('@/lib/serverConfig', () => ({ BOOT_SERVER: {} }));
mock.module('@/lib/serverUrl', () => ({ DEFAULT_WEB_ORIGIN: 'https://x.test', pathOnWebOrigin: () => null, webUrl: () => '' }));

let links: typeof import('@/lib/links');
let share: typeof import('@/lib/shareLink');
let cover: typeof import('./cover');
beforeAll(async () => {
  cover = await import('./cover');
  links = await import('@/lib/links');
  share = await import('@/lib/shareLink');
});
beforeEach(() => {
  log.length = 0;
});

test('the in-app browser stops the voice before it opens', async () => {
  const release = cover.bindReadAloudCover(() => void log.push('stop'));
  await links.openInAppBrowser('https://example.com/a');
  expect(log).toEqual(['stop', 'browser']);
  release();
});

test('a web link opened from a reply goes through the same function, so it stops the voice too', async () => {
  const release = cover.bindReadAloudCover(() => void log.push('stop'));
  await links.openWebPage('https://example.com/a');
  expect(log).toEqual(['stop', 'browser']);
  release();
});

test('the share sheet for a link and for a message stops the voice before it opens', async () => {
  const release = cover.bindReadAloudCover(() => void log.push('stop'));
  share.shareLink('https://example.com/a');
  share.shareText('The words of a reply');
  expect(log).toEqual(['stop', 'share sheet', 'stop', 'share sheet']);
  release();
});

test('the conversation screen opens the share sheet through lib/shareLink alone', async () => {
  const screen = await Bun.file(`${import.meta.dir}/../../app/session/[id].tsx`).text();
  expect(screen).not.toContain('Share.share');
});

test('with no conversation screen bound they open as they did', async () => {
  await links.openInAppBrowser('https://example.com/a');
  share.shareLink('https://example.com/a');
  expect(log).toEqual(['browser', 'share sheet']);
});
