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
mock.module('@/lib/linkRoutes', () => ({ mobileRouteForUrl: () => null }));
mock.module('@/lib/tabNavigation', () => ({ goToTab: () => {}, isTabAddress: () => false }));
mock.module('@/constants/Theme', () => ({ Theme: { blue: '#00f', bg: '#fff' } }));
mock.module('@/lib/serverConfig', () => ({ BOOT_SERVER: {} }));
mock.module('@/lib/serverUrl', () => ({ DEFAULT_WEB_ORIGIN: 'https://x.test', pathOnWebOrigin: () => null, webUrl: () => '' }));

let links: typeof import('@/lib/links');
let shareLink: typeof import('@/lib/shareLink').shareLink;
let cover: typeof import('./cover');
beforeAll(async () => {
  cover = await import('./cover');
  links = await import('@/lib/links');
  ({ shareLink } = await import('@/lib/shareLink'));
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

test('the share sheet for a link stops the voice before it opens', async () => {
  const release = cover.bindReadAloudCover(() => void log.push('stop'));
  shareLink('https://example.com/a');
  expect(log.slice(0, 2)).toEqual(['stop', 'share sheet']);
  release();
});

test('with no conversation screen bound they open as they did', async () => {
  await links.openInAppBrowser('https://example.com/a');
  shareLink('https://example.com/a');
  expect(log).toEqual(['browser', 'share sheet']);
});
