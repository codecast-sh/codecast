import { expect, test } from 'bun:test';
import { PENDING_TAP_TTL_MS, parsePendingTap, pushServerTarget, tapIsForServer, type KnownServer } from './pushServer';

const DEFAULT = 'https://convex.codecast.sh';
const OWN = 'https://convex.example.com';
const PORTED = 'https://corp.example.com:3210';
const known: KnownServer[] = [
  { url: DEFAULT, webOrigin: null, isDefault: true },
  { url: OWN, webOrigin: 'https://app.example.com', isDefault: false },
  { url: PORTED, webOrigin: null, isDefault: false },
];

test('a push from the server the app is on, or with no stamp, opens here', () => {
  expect(pushServerTarget('convex.example.com', known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget(undefined, known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget('', known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget(42, known, OWN)).toEqual({ kind: 'here' });
});

test('a push from another known server switches to it', () => {
  expect(pushServerTarget('Convex.Example.com', known, DEFAULT)).toEqual({ kind: 'switch', url: OWN, webOrigin: 'https://app.example.com', isDefault: false });
  expect(pushServerTarget('convex.codecast.sh', known, OWN)).toEqual({ kind: 'switch', url: DEFAULT, webOrigin: null, isDefault: true });
  expect(pushServerTarget('corp.example.com:3210', known, OWN)).toMatchObject({ kind: 'switch', url: PORTED });
});

test('a push from a server the phone does not know never moves the app', () => {
  expect(pushServerTarget('stranger.example.org', known, OWN)).toEqual({ kind: 'here' });
});

test('a pending tap is fresh for a while, and belongs to one server', () => {
  const tap = { id: 'n1', server: 'convex.example.com', at: 1_000, actionIdentifier: 'default', data: { conversationId: 'jx7' } };
  const raw = JSON.stringify(tap);
  expect(parsePendingTap(raw, 1_000 + PENDING_TAP_TTL_MS)).toEqual(tap);
  expect(parsePendingTap(raw, 1_001 + PENDING_TAP_TTL_MS)).toBeNull();
  expect(parsePendingTap('{"id":1}', 1_000)).toBeNull();
  expect(parsePendingTap(null, 1_000)).toBeNull();
  expect(tapIsForServer(tap, OWN)).toBe(true);
  expect(tapIsForServer(tap, DEFAULT)).toBe(false);
});
