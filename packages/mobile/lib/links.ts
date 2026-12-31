/**
 * One place that decides what happens when a link is tapped.
 *
 * Three destinations, in order of preference:
 *
 *  1. A codecast object URL (https://codecast.sh/tasks/ct-42, /conversation/…,
 *     /share/<token>) routes INSIDE the app. `Linking.openURL` cannot do this:
 *     iOS never re-enters your own app through a universal link you opened
 *     yourself, so a codecast link used to bounce the reader out to Safari and
 *     a signed-out web page.
 *  2. Any other http(s) URL opens in the in-app browser (Safari View
 *     Controller): the reader keeps their place in the conversation, and the
 *     page inherits Safari's cookies so they stay signed in wherever they go.
 *  3. Everything else (mailto:, tel:, custom schemes) goes to the system.
 *
 * The URL → route table lives in `lib/linkRoutes` and is shared with the
 * deep-link handler in `app/+native-intent.tsx`, so a link tapped inside the app and
 * the same link tapped in Mail land on exactly the same screen.
 */

import { Linking } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { router } from 'expo-router';
import { mobileRouteForUrl } from '@/lib/linkRoutes';
import { goToTab, isTabAddress, type TabRouter } from '@/lib/tabNavigation';
import { Theme } from '@/constants/Theme';
import { coverWhile, stopReadAloudForCover } from '@/lib/readAloud/cover';
import { BOOT_SERVER } from '@/lib/serverConfig';
import { DEFAULT_WEB_ORIGIN, pathOnWebOrigin, webUrl } from '@/lib/serverUrl';

/** The web app's address, for a page the phone has no screen of its own for:
 *  codecast.sh, or a self-hosted server's own web app (null when that server
 *  never said where it is, and then no web link is offered). */
export const WEB_ORIGIN: string | null = BOOT_SERVER.webOrigin;

/** An absolute link to `path` on the web app, or null when there is none. */
export function webLink(path: string): string | null {
  return webUrl(WEB_ORIGIN, path);
}

export {
  MOBILE_ENTITY_ROUTE,
  mobileEntityRoute,
  mobileRouteForUrl,
  shortenUrl,
  trimUrlTail,
  urlPattern,
  URL_SOURCE,
} from '@/lib/linkRoutes';

/**
 * Open a route a link resolved to (mobileRouteForUrl). A page of its own is
 * pushed over what is open; a tab is gone to, never stacked (lib/tabNavigation).
 */
export function openAppRoute(to: TabRouter & { push: (href: never) => void }, route: string): void {
  if (isTabAddress(route)) goToTab(to, route);
  else to.push(route as never);
}

/** A link in full, and the screen of this app it opens (null when the phone has none for it). */
function resolveLink(trimmed: string): { absolute: string | null; route: string | null } {
  // A path ("/decisions/sd-12", what notifications and the server store) is
  // an address in this app. A bare "www.example.com" has no scheme; everything
  // else keeps its own. Normalise first, so "www.codecast.sh/tasks/ct-42" is
  // recognised as ours. Routing reads codecast.sh's URL vocabulary, so a path,
  // or a link to a self-hosted server's own web app, is routed in that form;
  // only a page the phone has no screen for opens on the real web app.
  const absolute = trimmed.startsWith('/')
    ? webLink(trimmed)
    : /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const local = trimmed.startsWith('/') ? trimmed : absolute && pathOnWebOrigin(absolute, WEB_ORIGIN);
  return { absolute, route: mobileRouteForUrl(local ? `${DEFAULT_WEB_ORIGIN}${local}` : absolute ?? trimmed) };
}

/** Whether openLink shows this link on a screen of the app, which a modal it was tapped in would cover. */
export function opensInApp(url: string): boolean {
  const trimmed = url?.trim();
  return !!trimmed && !!resolveLink(trimmed).route;
}

/**
 * Open a tapped link. Never throws and never rejects — a dead link must not
 * take down the screen that rendered it.
 */
export async function openLink(url: string): Promise<void> {
  const trimmed = url?.trim();
  if (!trimmed) return;
  const { absolute, route } = resolveLink(trimmed);
  if (route) {
    openAppRoute(router, route);
    return;
  }

  if (absolute) await openWebPage(absolute);
}

/**
 * Open a URL as a web page, never as an app screen: the in-app browser sheet,
 * else the system handler. For a page the phone has no screen for yet (a
 * call's video), where openLink would route an app URL back into the app.
 */
export async function openWebPage(absolute: string): Promise<void> {
  if (/^https?:/i.test(absolute)) {
    try {
      await openInAppBrowser(absolute);
      return;
    } catch {
      // Fall through to the system handler.
    }
  }

  try {
    await Linking.openURL(absolute);
  } catch {
    // Nothing can open it: stay put rather than surfacing a native error.
  }
}

/**
 * Open a URL in the system browser (Safari), leaving the app. Only for the
 * reader's own explicit ask, such as a published page's Open in browser:
 * every other codecast destination opens its screen here.
 */
export async function openInBrowser(url: string): Promise<void> {
  try {
    await Linking.openURL(url);
  } catch {
    // Nothing can open it: stay put rather than surfacing a native error.
  }
}

/** The in-app browser sheet; resolves when it closes (on Android, once it opened). */
export function openInAppBrowser(url: string): Promise<WebBrowser.WebBrowserResult> {
  // The sheet hides the Stop pill of a reply being read: the voice stops as it opens.
  stopReadAloudForCover();
  const closed = WebBrowser.openBrowserAsync(url, {
    presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
    controlsColor: Theme.blue,
    toolbarColor: Theme.bg,
  });
  // A new reply is not read under the sheet.
  coverWhile(closed);
  return closed;
}
