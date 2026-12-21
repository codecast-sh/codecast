import { expect, test } from 'bun:test';
import { PENDING_TAP_TTL_MS, knownServers, parsePendingTap, pushServerTarget, stampIsHere, stampsUnreported, tapIsForServer, type KnownServer } from './pushServer';
import { resolveServerList, withServer, withStamp } from './serverList';

const DEFAULT = 'https://convex.codecast.sh';
const OWN = 'https://convex.example.com';
const PORTED = 'https://corp.example.com:3210';
// Servers that reported nothing yet are matched on the host they were typed as.
const known: KnownServer[] = [
  { url: DEFAULT, webOrigin: null, isDefault: true, stamp: null },
  { url: OWN, webOrigin: 'https://app.example.com', isDefault: false, stamp: null },
  { url: PORTED, webOrigin: null, isDefault: false, stamp: null },
];

test('a push from the server the app is on, or with no stamp, opens here', () => {
  expect(pushServerTarget('convex.example.com', known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget(undefined, known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget('', known, OWN)).toEqual({ kind: 'here' });
  expect(pushServerTarget(42, known, OWN)).toEqual({ kind: 'here' });
});

// codecast.sh plus an older self-hosted server that sends no stamp: the push
// cannot be told apart, and its ids acted on the wrong server are worse than a tap that opens nothing.
test('an unstamped push is the current server\'s only while no other server holds a session', () => {
  expect(pushServerTarget(undefined, known, OWN, false)).toEqual({ kind: 'here' });
  expect(pushServerTarget(undefined, known, OWN, true)).toEqual({ kind: 'unstamped' });
  expect(pushServerTarget('', known, DEFAULT, true)).toEqual({ kind: 'unstamped' });
  expect(pushServerTarget(42, known, DEFAULT, true)).toEqual({ kind: 'unstamped' });
  // A stamped push is matched as before, whoever else is signed in.
  expect(pushServerTarget('convex.example.com', known, OWN, true)).toEqual({ kind: 'here' });
  expect(pushServerTarget('convex.example.com', known, DEFAULT, true)).toMatchObject({ kind: 'switch', url: OWN });
});

test('a push from another known server switches to it', () => {
  expect(pushServerTarget('Convex.Example.com', known, DEFAULT)).toEqual({ kind: 'switch', url: OWN, webOrigin: 'https://app.example.com', isDefault: false });
  expect(pushServerTarget('convex.codecast.sh', known, OWN)).toEqual({ kind: 'switch', url: DEFAULT, webOrigin: null, isDefault: true });
  expect(pushServerTarget('corp.example.com:3210', known, OWN)).toMatchObject({ kind: 'switch', url: PORTED });
});

test('a stamped push no known server owns opens nothing, here or anywhere', () => {
  expect(pushServerTarget('stranger.example.org', known, OWN)).toEqual({ kind: 'unknown', host: 'stranger.example.org' });
});

// The server's stamp is its own idea of its address: behind a proxy or an alias
// it is not what the person typed, and it is what the push carries.
const proxied: KnownServer[] = [
  { url: DEFAULT, webOrigin: null, isDefault: true, stamp: 'convex.codecast.sh' },
  { url: 'https://phone-proxy.example.com', webOrigin: null, isDefault: false, stamp: '127.0.0.1:3210' },
  { url: 'https://alias.example.com', webOrigin: null, isDefault: false, stamp: 'internal.example.net' },
];

test('a push is matched on the stamp the server reported, not on the typed address', () => {
  expect(pushServerTarget('internal.example.net', proxied, 'https://phone-proxy.example.com')).toMatchObject({ kind: 'switch', url: 'https://alias.example.com' });
  expect(pushServerTarget('127.0.0.1:3210', proxied, 'https://phone-proxy.example.com')).toEqual({ kind: 'here' });
});

test('a push from A is never taken for B because B was typed as the host A stamps', () => {
  // The old rule matched A's stamp against B's typed host and opened A's ids on B.
  const typedAsA: KnownServer[] = [
    { url: 'https://convex.a.test', webOrigin: null, isDefault: false, stamp: 'convex.a.test' },
    { url: 'https://b.example.com', webOrigin: null, isDefault: false, stamp: 'internal.b.test' },
  ];
  expect(pushServerTarget('convex.a.test', typedAsA, 'https://b.example.com')).toMatchObject({ kind: 'switch', url: 'https://convex.a.test' });
  expect(pushServerTarget('b.example.com', typedAsA, 'https://b.example.com')).toEqual({ kind: 'unknown', host: 'b.example.com' });
});

test('a server that has not reported a stamp is worth asking before a push is turned away', () => {
  expect(stampsUnreported(known, OWN)).toBe(true);
  expect(stampsUnreported(proxied, OWN)).toBe(false);
  // The build's own server only counts while the app is on it.
  expect(stampsUnreported([{ url: DEFAULT, webOrigin: null, isDefault: true, stamp: null }], OWN)).toBe(false);
  expect(stampsUnreported([{ url: DEFAULT, webOrigin: null, isDefault: true, stamp: null }], DEFAULT)).toBe(true);
});

test('a pending tap is fresh for a while, and belongs to one server', () => {
  const tap = { id: 'n1', server: 'convex.example.com', at: 1_000, actionIdentifier: 'default', data: { conversationId: 'jx7' } };
  const raw = JSON.stringify(tap);
  expect(parsePendingTap(raw, 1_000 + PENDING_TAP_TTL_MS)).toEqual(tap);
  expect(parsePendingTap(raw, 1_001 + PENDING_TAP_TTL_MS)).toBeNull();
  expect(parsePendingTap('{"id":1}', 1_000)).toBeNull();
  expect(parsePendingTap(null, 1_000)).toBeNull();
  expect(tapIsForServer(tap, 'convex.example.com')).toBe(true);
  expect(tapIsForServer(tap, 'convex.codecast.sh')).toBe(false);
});

// Two servers can answer to one stamp: two self-hosted origins both say
// 127.0.0.1:3210, or an added server reports the build's own stamp. The ids of a
// push they cannot tell apart must never open on whichever is active.
const dup = (a: string | null, b: string | null): KnownServer[] => [
  { url: DEFAULT, webOrigin: null, isDefault: true, stamp: 'convex.codecast.sh' },
  { url: 'https://one.example.com', webOrigin: null, isDefault: false, stamp: a },
  { url: 'https://two.example.com', webOrigin: null, isDefault: false, stamp: b },
];

test('a stamp more than one server goes by is ambiguous, whichever is active', () => {
  const both = dup('127.0.0.1:3210', '127.0.0.1:3210');
  expect(pushServerTarget('127.0.0.1:3210', both, 'https://one.example.com')).toEqual({ kind: 'ambiguous', host: '127.0.0.1:3210' });
  expect(pushServerTarget('127.0.0.1:3210', both, 'https://two.example.com')).toEqual({ kind: 'ambiguous', host: '127.0.0.1:3210' });
  // The build's own server too: an entry that stored its stamp holds it no more.
  const spoofed = dup('convex.codecast.sh', null);
  expect(pushServerTarget('convex.codecast.sh', spoofed, 'https://one.example.com')).toEqual({ kind: 'ambiguous', host: 'convex.codecast.sh' });
  expect(pushServerTarget('convex.codecast.sh', spoofed, DEFAULT)).toEqual({ kind: 'ambiguous', host: 'convex.codecast.sh' });
});

test('a typed host never claims the build\'s own host or another entry\'s stamp', () => {
  const typed: KnownServer[] = [
    { url: DEFAULT, webOrigin: null, isDefault: true, stamp: null },
    { url: 'http://convex.codecast.sh:8080', webOrigin: null, isDefault: false, stamp: null },
    { url: 'https://internal.a.test', webOrigin: null, isDefault: false, stamp: null },
    { url: 'https://a.example.com', webOrigin: null, isDefault: false, stamp: 'internal.a.test' },
  ];
  // The lookalike typed as codecast.sh's host does not take codecast.sh's pushes.
  expect(pushServerTarget('convex.codecast.sh', typed, 'http://convex.codecast.sh:8080')).toMatchObject({ kind: 'switch', isDefault: true });
  expect(pushServerTarget('convex.codecast.sh:8080', typed, DEFAULT)).toMatchObject({ kind: 'switch', url: 'http://convex.codecast.sh:8080' });
  // A server typed as the host another entry reported is not that entry.
  expect(pushServerTarget('internal.a.test', typed, 'https://internal.a.test')).toMatchObject({ kind: 'switch', url: 'https://a.example.com' });
  // Two entries typed as one host are not told apart either.
  const twice: KnownServer[] = [typed[0], { url: 'https://x.example.com/a', webOrigin: null, isDefault: false, stamp: null }, { url: 'https://x.example.com/b', webOrigin: null, isDefault: false, stamp: null }];
  expect(pushServerTarget('x.example.com', twice, 'https://x.example.com/a')).toEqual({ kind: 'ambiguous', host: 'x.example.com' });
});

test('two servers that both report one stamp never route its pushes to either', () => {
  // The second is refused the stamp, so before this the first took every push under it.
  const twin = 'https://twin.example.com';
  let list = withServer(resolveServerList(null, null, null, DEFAULT), OWN, null, DEFAULT, '127.0.0.1:3210');
  list = withServer(list, twin, null, DEFAULT, '127.0.0.1:3210');
  expect(pushServerTarget('127.0.0.1:3210', knownServers(list, DEFAULT), DEFAULT)).toEqual({ kind: 'ambiguous', host: '127.0.0.1:3210' });
  expect(stampIsHere('127.0.0.1:3210', list, DEFAULT, OWN)).toBe(false);
  expect(stampIsHere('127.0.0.1:3210', list, DEFAULT, twin)).toBe(false);
  // The build's own server refused a stamp an added one held: codecast.sh's pushes are not the added one's.
  const spoofed = withStamp(withServer(resolveServerList(null, null, null, DEFAULT), OWN, null, DEFAULT, 'codecast.sh'), null, 'codecast.sh', DEFAULT);
  expect(pushServerTarget('codecast.sh', knownServers(spoofed, DEFAULT), DEFAULT)).toEqual({ kind: 'ambiguous', host: 'codecast.sh' });
});