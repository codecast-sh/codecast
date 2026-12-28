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

  test('the certificate hooks find the methods they route and wrap, and the gap they fill', () => {
    const hooks = swift('ClientCertHooks.swift');
    const named = [...hooks.matchAll(/NSSelectorFromString\("([^"]+)"\)/g)].map(([, name]) => name);
    // Every selector of the stock handler the fetch hook touches is defined in React Native's source, and the one it adds is not.
    for (const name of ['sendRequest:withDelegate:', 'cancelRequest:', 'URLSession:task:didCompleteWithError:', 'URLSession:task:willPerformHTTPRedirection:newRequest:completionHandler:']) {
      expect(named).toContain(name);
      expect(defined).toContain(name);
    }
    expect(handler).toMatch(/^- \(void\)invalidate$/m);
    expect(named).toContain('invalidate');
    expect(named).toContain('URLSession:task:didReceiveChallenge:completionHandler:');
    // Neither a request's challenge method nor a session's: with one of its own the handler would answer beside the hook.
    expect(defined.filter((name) => name.includes('Challenge'))).toEqual([]);
  });

  test("the stand-in for a request's delegate has every callback React Native's protocol names", () => {
    const protocol = readFileSync(join(dirname(require.resolve('react-native/package.json')), 'React/Base/RCTURLRequestDelegate.h'), 'utf8');
    const callbacks = [...protocol.matchAll(/^[-+] \([^)]*\)([^;]*);/gm)].map(([, head]) => [...head.matchAll(/(\w+):\s*\(/g)].map(([, part]) => `${part}:`).join(''));
    const hooks = swift('ClientCertHooks.swift');
    const leg = [...hooks.slice(hooks.indexOf('final class ArmedLeg')).matchAll(/@objc\(([^)]+)\)/g)].map(([, name]) => name);
    expect(callbacks.length).toBeGreaterThan(0);
    // One the leg lacks would never reach the request it stands in for.
    expect(leg.sort()).toEqual(callbacks.sort());
  });

  test('the handler keeps what the armed session relies on: one session per instance, its delegates by task, a session made on the first send', () => {
    // The armed instance is a second RCTHTTPRequestHandler: it needs its own session and table, and nothing shared between instances.
    expect(handler).toMatch(/NSURLSession \*_session;/);
    expect(handler).toMatch(/NSMapTable \*_delegates;/);
    expect(handler).toMatch(/_session = \[NSURLSession sessionWithConfiguration:configuration delegate:self/);
    expect(handler).not.toMatch(/static NSURLSession \*/);
    // A send after invalidate has no session to make a task with, so its answer is a nil task; the hook sends nothing to a retired handler.
    expect(handler).toMatch(/- \(void\)invalidate\n\{[^}]*self->_session = nil;/);
    expect(handler).toMatch(/NSURLSessionDataTask \*task = \[_session dataTaskWithRequest:request\];/);
    // The delegate hears every callback under the task it was given.
    expect(handler).toMatch(/\[delegate URLRequest:task didReceiveResponse:response\]/);
    expect(handler).toMatch(/\[delegate URLRequest:task didCompleteWithError:error\]/);
  });

  test('the network task still takes one request token and refuses a callback under another', () => {
    const task = readFileSync(join(dirname(require.resolve('react-native/package.json')), 'Libraries/Network/RCTNetworkTask.mm'), 'utf8');
    expect(task).toContain('validateRequestToken');
    expect(task).toMatch(/\[requestToken isEqual:_requestToken\]/);
  });
});
