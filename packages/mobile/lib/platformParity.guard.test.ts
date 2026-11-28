// Features that ship on one platform and stay hidden on another (ct-102989).
// Each case names a place a person on the phone, or on the standalone session
// page, should find something the other surface already gives them.
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { mobileRouteForUrl } from './linkRoutes';
import { NAV_PAGES, pagePath } from '@codecast/web/lib/navPages';

const MOBILE = join(import.meta.dir, '..');
const WEB = join(MOBILE, '..', 'web');
const read = (p: string) => readFileSync(p, 'utf8');

/** Every source file under a directory, tests left out. */
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('phone nav reaches every main page it has a screen for', () => {
  const places = read(join(MOBILE, 'components/nav/Places.tsx'));
  // A tab is a press away; a settings section is under the Settings tab; a
  // drawer row names its route in Places.
  const reachable = (route: string) =>
    route.startsWith('/(tabs)/') || route.startsWith('/settings/') || places.includes(`route: '${route}'`);

  for (const page of NAV_PAGES) {
    if (page.secondary) continue;
    const route = mobileRouteForUrl(pagePath(page));
    if (!route) continue; // no phone screen yet: not a nav question
    test(`${page.label} (${pagePath(page)} → ${route})`, () => {
      expect(reachable(route)).toBe(true);
    });
  }
});

test('phone session screen shows the triggers that belong to the session', () => {
  // The web strip picks a conversation's triggers with liveTriggersFor
  // (components/triggerStrip); the phone session screen uses none.
  const files = [join(MOBILE, 'app/session/[id].tsx'), ...sources(join(MOBILE, 'components/session'))];
  const uses = files.some((f) => read(f).includes('liveTriggersFor'));
  expect(uses).toBe(true);
});

test('standalone /conversation/<id> page sends every signed-in viewer to the inbox pane, where the trigger strip is', () => {
  // The page renders a conversation in place only for a signed-out guest on a
  // share link, and webListForConversation answers a guest with no triggers.
  // Every signed-in path (owner, team, shared) redirects into the inbox, whose
  // pane feeds ConversationDiffLayout a subHeaderContent holding
  // TriggerContextPanel. A signed-in path that renders in place would lose it.
  const page = read(join(WEB, 'app/conversation/[id]/ConversationPageClient.tsx'));
  const main = page.slice(page.indexOf('export default function ConversationPage'));
  const inPlace = [...main.matchAll(/return\s*\(?\s*<(\w+)/g)].map((m) => m[1]);
  const allowed = new Set(['RedirectToInbox', 'RedeemThenRedirect', 'GuestConversationView', 'RedirectToLogin', 'UnavailableView', 'ConversationLoadingSkeleton']);
  expect(inPlace.filter((c) => !allowed.has(c))).toEqual([]);
  expect(main.indexOf('if (!treatAsAuthed)')).toBeLessThan(main.indexOf('<GuestConversationView'));
  const queue = read(join(WEB, 'app/inbox/QueuePageClient.tsx'));
  expect(queue).toContain('<TriggerContextPanel');
  expect(queue).toContain('subHeaderContent={');
});
