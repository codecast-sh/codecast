import { describe, expect, test } from 'bun:test';
import {
  APP_MIN_SERVER_API_LEVEL,
  DEFAULT_WEB_ORIGIN,
  hostOf,
  isMissingFunctionError,
  normalizeServerUrl,
  normalizeWebOrigin,
  parseServerInfo,
  parseServerLink,
  pathOnWebOrigin,
  probeServer,
  resolveConvexUrl,
  resolveWebOrigin,
  sameServer,
  serverCompat,
  webUrl,
} from './serverUrl';

const DEFAULT = 'https://convex.codecast.sh';

describe('normalizeServerUrl', () => {
  test('keeps an https address, lowercases the host, drops trailing slashes', () => {
    expect(normalizeServerUrl(' https://Convex.Example.com/ ')).toEqual({ ok: true, url: 'https://convex.example.com', host: 'convex.example.com' });
    expect(normalizeServerUrl('https://example.com:3210')).toEqual({ ok: true, url: 'https://example.com:3210', host: 'example.com:3210' });
    expect(normalizeServerUrl('https://example.com/convex//')).toEqual({ ok: true, url: 'https://example.com/convex', host: 'example.com' });
  });

  test('puts https:// in front of a bare host', () => {
    expect(normalizeServerUrl('convex.example.com')).toEqual({ ok: true, url: 'https://convex.example.com', host: 'convex.example.com' });
  });

  test('refuses http and other schemes', () => {
    expect(normalizeServerUrl('http://convex.example.com').ok).toBe(false);
    expect(normalizeServerUrl('ftp://convex.example.com').ok).toBe(false);
    expect(normalizeServerUrl('javascript:alert(1)').ok).toBe(false);
  });

  test('refuses credentials, queries, fragments and junk', () => {
    expect(normalizeServerUrl('https://user:pass@example.com').ok).toBe(false);
    expect(normalizeServerUrl('https://example.com?x=1').ok).toBe(false);
    expect(normalizeServerUrl('https://example.com#top').ok).toBe(false);
    expect(normalizeServerUrl('https://exa mple.com').ok).toBe(false);
    expect(normalizeServerUrl('https://-bad-.com').ok).toBe(false);
    expect(normalizeServerUrl('').ok).toBe(false);
    expect(normalizeServerUrl('   ').ok).toBe(false);
    expect(normalizeServerUrl(`https://${'a'.repeat(2050)}.com`).ok).toBe(false);
  });

  test('points a .convex.site address at the .convex.cloud one', () => {
    const check = normalizeServerUrl('https://happy-otter-123.convex.site');
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.error).toContain('.convex.cloud');
  });
});

describe('server identity', () => {
  test('hostOf names host and port', () => {
    expect(hostOf('https://Convex.Example.com:443/x')).toBe('convex.example.com:443');
    expect(hostOf('not a url')).toBe('not a url');
  });

  test('sameServer ignores case and trailing slashes', () => {
    expect(sameServer('https://CONVEX.codecast.sh/', DEFAULT)).toBe(true);
    expect(sameServer('convex.codecast.sh', DEFAULT)).toBe(true);
    expect(sameServer('https://convex.example.com', DEFAULT)).toBe(false);
  });
});

describe('resolveConvexUrl', () => {
  test('unset means the build default, exactly', () => {
    expect(resolveConvexUrl(null, DEFAULT)).toEqual({ url: DEFAULT, custom: false });
    expect(resolveConvexUrl(undefined, DEFAULT)).toEqual({ url: DEFAULT, custom: false });
    expect(resolveConvexUrl('', DEFAULT)).toEqual({ url: DEFAULT, custom: false });
  });

  test('a dev build default is kept as is', () => {
    expect(resolveConvexUrl(null, 'http://127.0.0.1:3210')).toEqual({ url: 'http://127.0.0.1:3210', custom: false });
  });

  test('a stored server wins, normalized', () => {
    expect(resolveConvexUrl('https://Convex.Example.com/', DEFAULT)).toEqual({ url: 'https://convex.example.com', custom: true });
  });

  test('a stored copy of the default, or a broken value, is the default', () => {
    expect(resolveConvexUrl('https://convex.codecast.sh/', DEFAULT)).toEqual({ url: DEFAULT, custom: false });
    expect(resolveConvexUrl('http://insecure.example.com', DEFAULT)).toEqual({ url: DEFAULT, custom: false });
  });
});

describe('web origin', () => {
  test('normalizeWebOrigin accepts http(s) origins and strips trailing slashes', () => {
    expect(normalizeWebOrigin('https://Codecast.Example.com/')).toBe('https://codecast.example.com');
    expect(normalizeWebOrigin('http://intranet:3200')).toBe('http://intranet:3200');
    expect(normalizeWebOrigin('https://example.com/app/')).toBe('https://example.com/app');
  });

  test('normalizeWebOrigin rejects everything else', () => {
    for (const bad of [null, undefined, 42, '', 'example.com', 'javascript:alert(1)', 'https://user@example.com', 'https://example.com?x=1']) {
      expect(normalizeWebOrigin(bad)).toBeNull();
    }
  });

  test('the default server builds on codecast.sh; a custom one only on what it said', () => {
    expect(resolveWebOrigin(false, null)).toBe(DEFAULT_WEB_ORIGIN);
    expect(resolveWebOrigin(false, 'https://other.example.com')).toBe(DEFAULT_WEB_ORIGIN);
    expect(resolveWebOrigin(true, 'https://codecast.example.com/')).toBe('https://codecast.example.com');
    expect(resolveWebOrigin(true, null)).toBeNull();
    expect(resolveWebOrigin(true, 'garbage')).toBeNull();
  });

  test('webUrl builds links on the origin, or none without one', () => {
    expect(webUrl('https://codecast.example.com', '/join/ABC123')).toBe('https://codecast.example.com/join/ABC123');
    expect(webUrl('https://codecast.example.com', 'a/slug')).toBe('https://codecast.example.com/a/slug');
    expect(webUrl(DEFAULT_WEB_ORIGIN, '/conversation/x#msg-y')).toBe('https://codecast.sh/conversation/x#msg-y');
    expect(webUrl(null, '/join/ABC123')).toBeNull();
  });

  test('pathOnWebOrigin maps the custom web app onto paths, nothing else', () => {
    const origin = 'https://codecast.example.com';
    expect(pathOnWebOrigin('https://codecast.example.com/tasks/ct-1', origin)).toBe('/tasks/ct-1');
    expect(pathOnWebOrigin('https://codecast.example.com', origin)).toBe('/');
    expect(pathOnWebOrigin('https://codecast.example.com?x=1', origin)).toBe('/?x=1');
    expect(pathOnWebOrigin('https://codecast.example.com.evil.test/tasks/ct-1', origin)).toBeNull();
    expect(pathOnWebOrigin('https://other.example.com/tasks/ct-1', origin)).toBeNull();
    expect(pathOnWebOrigin('https://codecast.sh/tasks/ct-1', DEFAULT_WEB_ORIGIN)).toBeNull();
    expect(pathOnWebOrigin('https://codecast.example.com/tasks/ct-1', null)).toBeNull();
  });
});

describe('parseServerLink', () => {
  test('reads the url from the app scheme and the path form', () => {
    expect(parseServerLink('codecast://server?url=https%3A%2F%2Fconvex.example.com')).toBe('https://convex.example.com');
    expect(parseServerLink('codecast://server/?url=https://convex.example.com')).toBe('https://convex.example.com');
    expect(parseServerLink('/server?foo=1&url=convex.example.com')).toBe('convex.example.com');
  });

  test('ignores other links and links without an address', () => {
    expect(parseServerLink('codecast://conversation/abc')).toBeNull();
    expect(parseServerLink('codecast://servers?url=x')).toBeNull();
    expect(parseServerLink('https://codecast.sh/server?url=https://evil.test')).toBeNull();
    expect(parseServerLink('codecast://server')).toBeNull();
    expect(parseServerLink('codecast://server?url=')).toBeNull();
    expect(parseServerLink('codecast://server?url=%E0%A4%A')).toBeNull();
  });
});

describe('server info and compatibility', () => {
  test('parseServerInfo reads a valid answer and normalizes its origin', () => {
    expect(parseServerInfo({ apiLevel: 1, webOrigin: 'https://codecast.example.com/' })).toEqual({ apiLevel: 1, webOrigin: 'https://codecast.example.com', serverStamp: null });
    expect(parseServerInfo({ apiLevel: 3, webOrigin: null })).toEqual({ apiLevel: 3, webOrigin: null, serverStamp: null });
    expect(parseServerInfo({ apiLevel: 3, webOrigin: null, serverStamp: ' Internal.Example.NET:3210 ' })?.serverStamp).toBe('internal.example.net:3210');
    expect(parseServerInfo({ apiLevel: 3, webOrigin: null, serverStamp: 'not a host' })?.serverStamp).toBeNull();
  });

  test('parseServerInfo rejects other shapes', () => {
    for (const bad of [null, 'x', {}, { apiLevel: '1' }, { apiLevel: 1.5 }, { apiLevel: -1 }]) {
      expect(parseServerInfo(bad)).toBeNull();
    }
  });

  test('serverCompat compares against the app minimum', () => {
    expect(serverCompat({ apiLevel: APP_MIN_SERVER_API_LEVEL, webOrigin: null, serverStamp: null })).toBe('ok');
    expect(serverCompat({ apiLevel: APP_MIN_SERVER_API_LEVEL + 1, webOrigin: null, serverStamp: null })).toBe('ok');
    expect(serverCompat({ apiLevel: APP_MIN_SERVER_API_LEVEL - 1, webOrigin: null, serverStamp: null })).toBe('outdated');
    expect(serverCompat(null)).toBe('unknown');
  });

  test('a missing function is recognised from the Convex error', () => {
    expect(isMissingFunctionError(new Error("[Request ID: x] Server Error\nCould not find public function for 'systemConfig:getServerInfo'"))).toBe(true);
    expect(isMissingFunctionError(new Error('Network request failed'))).toBe(false);
    expect(isMissingFunctionError(undefined)).toBe(false);
  });
});

describe('probeServer', () => {
  test('a server that answers is checked, with its compatibility', async () => {
    const asked: string[] = [];
    const probe = await probeServer('Convex.Example.com/', async (url) => {
      asked.push(url);
      return { apiLevel: 1, webOrigin: 'https://codecast.example.com' };
    });
    expect(asked).toEqual(['https://convex.example.com']);
    expect(probe).toEqual({
      ok: true,
      url: 'https://convex.example.com',
      host: 'convex.example.com',
      info: { apiLevel: 1, webOrigin: 'https://codecast.example.com', serverStamp: null },
      compat: 'ok',
    });
  });

  test('an older Convex server without the query is accepted as unknown', async () => {
    const probe = await probeServer('https://old.example.com', async () => {
      throw new Error("Could not find public function for 'systemConfig:getServerInfo'");
    });
    expect(probe).toEqual({ ok: true, url: 'https://old.example.com', host: 'old.example.com', info: null, compat: 'unknown' });
  });

  test('an unreachable or non-Convex host is refused', async () => {
    const probe = await probeServer('https://example.com', async () => {
      throw new Error('Network request failed');
    });
    expect(probe.ok).toBe(false);
  });

  test('an invalid address never asks anyone', async () => {
    let asked = false;
    const probe = await probeServer('http://example.com', async () => {
      asked = true;
      return null;
    });
    expect(probe.ok).toBe(false);
    expect(asked).toBe(false);
  });
});
