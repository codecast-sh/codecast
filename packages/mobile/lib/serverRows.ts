// The rows of the server list screens, with no React Native in it: the build's
// own server first, then the custom ones as added. A row says what a person
// decides on: which server it is, whether it is the one the app is on, and
// whether it holds a session (so signing out of the others is never needed to
// switch).

import { type ServerList, authNamespaceOf } from './serverList';
import { hasSession } from './serverSessions';
import { hostOf, sameServer } from './serverUrl';

export type ServerRow = {
  url: string;
  host: string;
  webOrigin: string | null;
  /** The build's own server (codecast.sh): always listed, never removed. */
  isDefault: boolean;
  /** The one this launch is bound to. */
  active: boolean;
  signedIn: boolean;
};

export function buildServerRows(
  list: ServerList,
  defaultUrl: string,
  activeUrl: string,
  read: (key: string) => string | null,
): ServerRow[] {
  const row = (url: string, webOrigin: string | null, isDefault: boolean): ServerRow => ({
    url,
    host: hostOf(url),
    webOrigin,
    isDefault,
    active: sameServer(url, activeUrl),
    signedIn: hasSession(authNamespaceOf(list, isDefault ? null : url, defaultUrl), read),
  });
  return [row(defaultUrl, null, true), ...list.servers.map((s) => row(s.url, s.webOrigin, false))];
}

/** Whether a row can be forgotten: a custom server the app is not on that
 *  holds no session (signing out cleared its token and its cache). */
export function canForget(row: ServerRow): boolean {
  return !row.isDefault && !row.active && !row.signedIn;
}
