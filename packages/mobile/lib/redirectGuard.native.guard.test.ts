// The redirect guard and the certificate hooks wrap methods of React Native's
// request handler and step aside when it is not what they expect. A React Native
// upgrade that renames one would therefore turn them off in silence: redirects
// would carry access headers to other origins again. This reads the installed
// React Native source, so such an upgrade fails here instead.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const handler = readFileSync(join(dirname(require.resolve('react-native/package.json')), 'Libraries/Network/RCTHTTPRequestHandler.mm'), 'utf8');
const swift = (name: string) => readFileSync(join(import.meta.dir, '../modules/codecast-client-cert/ios', name), 'utf8');

/** The selectors a source file defines, `a:b:c:` for a method of three arguments. */
function selectorsOf(source: string): string[] {
  return [...source.matchAll(/^- \([^)]*\)([\s\S]*?)\n?\{/gm)].map(([, head]) => [...head.matchAll(/(\w+):\s*\(/g)].map(([, part]) => `${part}:`).join(''));
}
const wrapped = (source: string) => [...source.matchAll(/NSSelectorFromString\("(URLSession:[^"]+)"\)/g)].map(([, name]) => name);

describe('what the native hooks expect of React Native', () => {
  const defined = selectorsOf(handler);

  test('the class and the redirect method the guard wraps are there', () => {
    expect(handler).toContain('@implementation RCTHTTPRequestHandler');
    const [redirect, ...rest] = wrapped(swift('AccessHeaderGuard.swift'));
    expect(rest).toEqual([]);
    expect(redirect).toContain('willPerformHTTPRedirection');
    expect(defined).toContain(redirect);
  });

  test('the redirected request is still built from the one handed in, which is where the names come off', () => {
    const body = handler.slice(handler.indexOf('willPerformHTTPRedirection'));
    expect(body.slice(0, body.indexOf('\n}'))).toMatch(/=\s*\[request mutableCopy\]/);
  });

  test('the certificate hooks find the method they wrap and the gap they fill', () => {
    expect(wrapped(swift('ClientCertHooks.swift'))).toContain('URLSession:task:didCompleteWithError:');
    expect(defined).toContain('URLSession:task:didCompleteWithError:');
    expect(defined).not.toContain('URLSession:task:didReceiveChallenge:completionHandler:');
  });
});
