// What the phone's change screens work out for themselves (lib/changeScreen, lib/changeRoute, lib/secretToken).
// Run: cd packages/mobile && bun test lib/changeScreen.test.ts
import { afterEach, expect, test } from 'bun:test';
import { NO_FILTERS } from '@codecast/web/lib/changes/listGroups';
import { addressFilters, decodeListFilters, deployWhy, encodeListFilters, newWordsLedger, publicLinkLedger, replyContent, sessionName } from './changeScreen';
import { listedRoute } from './changeRoute';
import { canMakeSecret, secretToken } from './secretToken';

const t = ((s: string) => s) as Parameters<typeof publicLinkLedger>[1];
const g = globalThis as { expo?: unknown };
const native = g.expo;
afterEach(() => { g.expo = native; });

test('the filters survive being kept, whatever is in a repository or a task', () => {
  for (const f of [NO_FILTERS, { mine: true, repository: null, task: null }, { mine: true, repository: 'acme/a+b&c', task: 'ct-3' }]) expect(decodeListFilters(encodeListFilters(f))).toEqual(f);
  expect(decodeListFilters(undefined)).toEqual(NO_FILTERS);
});

test('an address names filters only when it carries one', () => {
  expect(addressFilters({})).toBeNull();
  expect(addressFilters({ mine: '1', repo: 'acme/app' })).toEqual({ mine: true, repository: 'acme/app', task: null });
  expect(addressFilters({ repo: ['acme/app'] })).toBeNull();
});

test('a listed change opens its own screen, else its pull request, else the session on it, else nothing', () => {
  const of = (links: Record<string, unknown>, writers: unknown[] = []) => listedRoute({ links, writers } as any);
  expect(of({ href: '/changes/chg-1', pr: '/pr/acme/app/7' })).toBe('/change/chg-1');
  expect(of({ href: null, pr: '/pr/acme/app/7' })).toBe('/pr/acme/app/7');
  expect(of({ href: null, pr: null }, [{ href: '/conversation/jx7abcd' }])).toContain('jx7abcd');
  expect(of({ href: null, pr: null })).toBeNull();
});

type Shared = Parameters<typeof publicLinkLedger>[0];
const change = (over: Partial<Shared>): Shared => ({ short_id: 'chg-1', title: 'Say why', title_source: 'person', summary: undefined, summary_source: undefined, ...over });

test('the public link says exactly what it shows, never words taken from a file, a task or a session', () => {
  const said = (over: Partial<Shared>) => publicLinkLedger(change(over), t).rows.map((r) => r.v);
  expect(said({ title: 'Edits to secret.ts', title_source: 'files' })).toEqual(['Anyone with the link', 'A code change', 'Its stages and their times']);
  expect(said({ summary: 'From the private task', summary_source: 'task' })).not.toContain('From the private task');
  for (const summary_source of ['person', 'writer'] as const) expect(said({ summary: 'It names the cause', summary_source })).toContain('It names the cause');
});

test('a link keeps its words until a person puts the new ones on it; with the same words there is nothing to review', () => {
  const shared_words = { title: 'Stops', summary: null };
  expect(newWordsLedger(change({ share_token: 'x', shared_words }), t)!.rows.map((r) => r.v)).toEqual(['Stops', 'Say why']);
  expect(newWordsLedger(change({ share_token: 'x', shared_words: { title: 'Say why', summary: null } }), t)).toBeNull();
  expect(newWordsLedger(change({ shared_words }), t)).toBeNull();
});

test('a reply names the change it is about, and brackets in a title cannot break the link', () => {
  expect(replyContent({ short_id: 'chg-1', title: 'Fix [web] crash' }, 'Hold')).toBe('@[Fix web crash chg-1]\n\nHold');
  expect(sessionName({ title: '  ', short_id: 'jx7' } as any)).toBe('jx7');
});

test('a target is offered only to someone who can send it, on green, with nothing on its way; for any other it says why', () => {
  const target = (over = {}, queue = {}) => ({ name: 'web', repository: 'acme/app', runs: 'here', can_deploy: true, queue: { head_ci: 'passed', reading: false, ...queue }, ...over }) as any;
  const why = (x: any) => deployWhy(x, [], t);
  expect(why(target())).toBeNull();
  expect([target({ can_deploy: false }), target({ runs: 'push' }), target({}, { head_ci: 'failed' }), target({}, { reading: true })].map(why)).toEqual(['Someone else sends it', 'Not sent from Codecast', 'CI failed on main', 'Reading what waits']);
});

test('a secret token comes from the system or not at all', () => {
  delete g.expo;
  expect([canMakeSecret(), secretToken()]).toEqual([false, null]);
  g.expo = { uuidv4: () => 'ABC-1' };
  expect([canMakeSecret(), secretToken()]).toEqual([true, 'abc-1']);
});
