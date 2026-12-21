import { describe, expect, test } from 'bun:test';
import { backendHostOf, CODECAST_BACKEND_HOST, phoneTelemetryAllowed } from './telemetryGate';

const boot = (convexUrl: unknown, readFailed: unknown = false) => ({ convexUrl, readFailed });

describe('phoneTelemetryAllowed', () => {
  test('codecast.sh starts, whatever the casing, path or port', () => {
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh'))).toBe(true);
    expect(phoneTelemetryAllowed(boot('https://Convex.CodeCast.sh/'))).toBe(true);
    expect(phoneTelemetryAllowed(boot(`https://${CODECAST_BACKEND_HOST}:443/x?y#z`))).toBe(true);
  });

  test('any other server starts nothing', () => {
    expect(phoneTelemetryAllowed(boot('https://happy-otter-123.convex.cloud'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://codecast.sh'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh.example.com'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://notconvex.codecast.sh'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://x.convex.codecast.sh'))).toBe(false);
  });

  test('a lookalike that only embeds the host starts nothing', () => {
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh@evil.example.com'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://evil.example.com/convex.codecast.sh'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://evil.example.com?h=convex.codecast.sh'))).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://evil.example.com#convex.codecast.sh'))).toBe(false);
  });

  test('an unreadable or unparseable server starts nothing', () => {
    for (const bad of [undefined, null, '', '   ', 'convex.codecast.sh', 'http://convex.codecast.sh', 'ftp://convex.codecast.sh', 'https://', 'https:///convex.codecast.sh', 'not a url', 42, {}]) {
      expect(phoneTelemetryAllowed(boot(bad))).toBe(false);
    }
    expect(phoneTelemetryAllowed(null)).toBe(false);
    expect(phoneTelemetryAllowed(undefined)).toBe(false);
    expect(phoneTelemetryAllowed({})).toBe(false);
  });

  test('a keychain that could not be read starts nothing, even on the fallback server', () => {
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh', true))).toBe(false);
    expect(phoneTelemetryAllowed({ convexUrl: 'https://convex.codecast.sh' })).toBe(false);
  });
});

describe('phoneTelemetryAllowed with the person\'s opt-out', () => {
  test('the opt-out off changes nothing', () => {
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh'), false)).toBe(true);
    expect(phoneTelemetryAllowed(boot('https://my-own.convex.cloud'), false)).toBe(false);
  });

  test('the opt-out on starts nothing, even on codecast.sh', () => {
    expect(phoneTelemetryAllowed(boot('https://convex.codecast.sh'), true)).toBe(false);
    expect(phoneTelemetryAllowed(boot('https://my-own.convex.cloud'), true)).toBe(false);
  });
});

describe('backendHostOf', () => {
  test('lowercases the host and drops port and path', () => {
    expect(backendHostOf(' https://Example.COM:8443/a/b ')).toBe('example.com');
  });
  test('refuses anything that is not an https address', () => {
    expect(backendHostOf('http://example.com')).toBeNull();
    expect(backendHostOf(null)).toBeNull();
  });
});
