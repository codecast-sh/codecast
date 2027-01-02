import { test, expect, describe } from 'bun:test';
import {
  mobileRouteForUrl,
  mobileEntityRoute,
  trimUrlTail,
  shortenUrl,
  urlPattern,
  isMentionStart,
  mobileNotificationRoute,
} from './linkRoutes';
import { MOBILE_SETTINGS_SECTIONS } from './settingsSections';

describe('mobileRouteForUrl', () => {
  test('codecast object URLs route in the app', () => {
    expect(mobileRouteForUrl('https://codecast.sh/tasks/ct-4102')).toBe('/task/ct-4102');
    expect(mobileRouteForUrl('https://codecast.sh/plans/pl-88')).toBe('/plan/pl-88');
    expect(mobileRouteForUrl('https://codecast.sh/conversation/abc123')).toBe('/session/abc123');
    expect(mobileRouteForUrl('https://www.codecast.sh/docs/xyz')).toBe('/doc/xyz');
    expect(mobileRouteForUrl('https://codecast.sh/decisions/sd-289')).toBe('/decisions/sd-289');
    expect(mobileRouteForUrl('https://codecast.sh/decisions/stacks/ds-4')).toBeNull();
    // A decision alone, and one of a set, keep what their address holds.
    expect(mobileRouteForUrl('https://codecast.sh/decisions/sd-2?set=sd-1,sd-2')).toBe('/decisions/sd-2?set=sd-1,sd-2');
    expect(mobileRouteForUrl('https://codecast.sh/decisions?set=sd-1,sd-2')).toBe('/decisions/sd-1?set=sd-1,sd-2');
    expect(mobileRouteForUrl('/decisions/sd-2?in=queue')).toBe('/decisions/sd-2');
  });

  test('share links of every kind land on the /share resolver screen', () => {
    expect(mobileRouteForUrl('https://codecast.sh/share/Tok123')).toBe('/share/Tok123');
    expect(mobileRouteForUrl('https://codecast.sh/share/doc/1a221088-1fc3-48c8-a814-71119676adf0'))
      .toBe('/share/doc/1a221088-1fc3-48c8-a814-71119676adf0');
    expect(mobileRouteForUrl('https://codecast.sh/share/plan/abc123def')).toBe('/share/plan/abc123def');
    expect(mobileRouteForUrl('https://codecast.sh/share/message/abc123def')).toBe('/share/message/abc123def');
    expect(mobileRouteForUrl('https://codecast.sh/share/change/abc123def')).toBe('/share/change/abc123def');
    // A sub-kind word with no token is a malformed link, not a token.
    expect(mobileRouteForUrl('https://codecast.sh/share/doc')).toBeNull();
  });

  test('a page link carrying its share token opens in the app with the token', () => {
    // The web share button's link, pasted in team chat: it used to fall
    // through to Safari because the token kept it from parsing as a reference.
    expect(mobileRouteForUrl('https://codecast.sh/conversation/jx72x09rbqp73a1ah3dg5p6dc98hmbwg?share=296274eb-764f-46fb-b73c-b5dd0c2a1ce0'))
      .toBe('/share/296274eb-764f-46fb-b73c-b5dd0c2a1ce0');
    expect(mobileRouteForUrl('https://codecast.sh/docs/jd7abc123def456ghi789jkl012mno34?share=Tok123')).toBe('/doc/jd7abc123def456ghi789jkl012mno34?share=Tok123');
    expect(mobileRouteForUrl('https://codecast.sh/plans/pl-88?share=Tok123')).toBe('/plan/pl-88?share=Tok123');
    expect(mobileRouteForUrl('https://codecast.sh/tasks/ct-4102?share=Tok123')).toBe('/task/ct-4102');
    expect(mobileRouteForUrl('https://example.com/conversation/jx72x09rbqp73a1ah3dg5p6dc98hmbwg?share=x')).toBeNull();
  });

  test('settings sections the phone has a page for open there', () => {
    expect(mobileRouteForUrl('https://codecast.sh/settings/devices')).toBe('/settings/devices');
    expect(mobileRouteForUrl('https://codecast.sh/settings/notifications')).toBe('/settings/notifications');
    expect(mobileRouteForUrl('/settings/migrate')).toBe('/moves');
    expect(mobileRouteForUrl('https://codecast.sh/settings')).toBe('/(tabs)/settings');
    expect(mobileRouteForUrl('https://codecast.sh/settings/keyboard')).toBeNull();
  });

  test('a link to one message opens its session at that message', () => {
    expect(mobileRouteForUrl('https://codecast.sh/conversation/jx72x09rbqp73a1ah3dg5p6dc98hmbwg#msg-jn7abcdefghijklmnopqrstuvwxyz012'))
      .toBe('/session/jx72x09rbqp73a1ah3dg5p6dc98hmbwg?message=jn7abcdefghijklmnopqrstuvwxyz012');
  });

  test('the retired assistant lane leads to the main app screens', () => {
    expect(mobileRouteForUrl('https://codecast.sh/simple')).toBe('/(tabs)/inbox');
    expect(mobileRouteForUrl('https://codecast.sh/simple/approvals')).toBe('/decisions');
    expect(mobileRouteForUrl('https://codecast.sh/simple/routines')).toBe('/(tabs)/tasks?segment=routines');
    expect(mobileRouteForUrl('https://codecast.sh/triggers')).toBe('/(tabs)/tasks?segment=routines');
    expect(mobileRouteForUrl('https://codecast.sh/team/activity?member=abc')).toBe('/(tabs)/chat?segment=activity');
    expect(mobileRouteForUrl('https://codecast.sh/simple/c/jx7abc123?x=1')).toBe('/session/jx7abc123');
    expect(mobileRouteForUrl('/simple/plan/')).toBe('/settings/plan');
    expect(mobileRouteForUrl('https://codecast.sh/simple/connections?whisk=connected')).toBe('/settings/mail');
    expect(mobileRouteForUrl('https://codecast.sh/simpler')).toBeNull();
  });

  test('web pages the phone has a screen for open there', () => {
    expect(mobileRouteForUrl('https://codecast.sh/inbox')).toBe('/(tabs)/inbox');
    expect(mobileRouteForUrl('https://codecast.sh/questions')).toBe('/decisions');
    expect(mobileRouteForUrl('https://codecast.sh/decisions?tab=team')).toBe('/decisions');
    expect(mobileRouteForUrl('https://codecast.sh/settings/plan?billing=done')).toBe('/settings/plan');
    expect(mobileRouteForUrl('https://codecast.sh/settings/integrations')).toBe('/settings/mail');
  });

  test('the tasks, notifications and settings pages open their tabs', () => {
    expect(mobileRouteForUrl('https://codecast.sh/tasks')).toBe('/(tabs)/tasks');
    expect(mobileRouteForUrl('/tasks/')).toBe('/(tabs)/tasks');
    expect(mobileRouteForUrl('https://codecast.sh/notifications')).toBe('/(tabs)/notifications');
    expect(mobileRouteForUrl('https://codecast.sh/settings')).toBe('/(tabs)/settings');
  });

  test('a settings section the phone has opens its page', () => {
    for (const key of MOBILE_SETTINGS_SECTIONS) {
      // Plan and mail are reached by the web's own names for them too.
      expect(mobileRouteForUrl(`https://codecast.sh/settings/${key}`)).toBe(`/settings/${key}`);
    }
    // The link the Notifications tab's own "manage devices" row opens.
    expect(mobileRouteForUrl('https://codecast.sh/settings/devices')).toBe('/settings/devices');
    expect(mobileRouteForUrl('/settings/notifications/')).toBe('/settings/notifications');
  });

  test('the Vault and a secret open the Vault settings page', () => {
    expect(mobileRouteForUrl('https://codecast.sh/vault')).toBe('/settings/vault');
    expect(mobileRouteForUrl('/vault?s=sec-4')).toBe('/settings/vault?s=sec-4');
    expect(mobileEntityRoute('secret', 'sec-12')).toBe('/settings/vault?s=sec-12');
  });

  test("the web's short page names open the same screens", () => {
    expect(mobileRouteForUrl('https://codecast.sh/approvals')).toBe('/decisions');
    expect(mobileRouteForUrl('https://codecast.sh/plan')).toBe('/settings/plan');
    expect(mobileRouteForUrl('/mail')).toBe('/settings/mail');
    expect(mobileRouteForUrl('https://codecast.sh/integrations/')).toBe('/settings/mail');
    expect(mobileRouteForUrl('https://codecast.sh/routines')).toBe('/(tabs)/tasks?segment=routines');
  });

  test('invites and chat land on the chat tab', () => {
    expect(mobileRouteForUrl('https://codecast.sh/join/abc')).toBe('/(tabs)/chat');
    expect(mobileRouteForUrl('https://codecast.sh/chat')).toBe('/(tabs)/chat');
  });

  test('calls, plans and docs open their own screens', () => {
    expect(mobileRouteForUrl('https://codecast.sh/calls')).toBe('/calls');
    expect(mobileRouteForUrl('https://codecast.sh/plans')).toBe('/(tabs)/tasks?segment=plans');
    expect(mobileRouteForUrl('/docs')).toBe('/(tabs)/tasks?segment=docs');
  });

  test('the org, a role and the root open their screens; a tab link opens the board', () => {
    expect(mobileRouteForUrl('https://codecast.sh/org')).toBe('/org');
    expect(mobileRouteForUrl('/org/or-12')).toBe('/org/or-12');
    expect(mobileRouteForUrl('https://codecast.sh/org/workspace')).toBe('/org/workspace');
    expect(mobileRouteForUrl('https://codecast.sh/org/or-12?tab=feed')).toBe('/org/or-12/board');
    expect(mobileRouteForUrl('https://example.com/org/or-12')).toBeNull();
  });

  test('a role reference opens its screen; a person opens the person screen by handle', () => {
    expect(mobileEntityRoute('role', 'or-12')).toBe('/org/or-12');
    expect(mobileEntityRoute('person', 'samvit')).toBe('/person/samvit');
    expect(mobileEntityRoute('person', '@samvit')).toBe('/person/samvit');
    expect(mobileEntityRoute('person', ' ')).toBeNull();
    expect(mobileRouteForUrl('https://codecast.sh/org/@samvit')).toBe('/person/samvit');
    expect(mobileRouteForUrl('/org/%40samvit')).toBe('/person/samvit');
    expect(mobileRouteForUrl('https://codecast.sh/team/samvit')).toBe('/person/samvit');
    expect(mobileRouteForUrl('https://codecast.sh/team/activity')).toBe('/(tabs)/chat?segment=activity');
    expect(mobileRouteForUrl('https://codecast.sh/team/charts')).toBeNull();
  });

  test('a project and a goal open their own screens from every address', () => {
    expect(mobileEntityRoute('project', 'pj-mf3k2a')).toBe('/project/pj-mf3k2a');
    expect(mobileEntityRoute('initiative', 'in-2')).toBe('/goal/in-2');
    expect(mobileRouteForUrl('https://codecast.sh/projects/pj-mf3k2a')).toBe('/project/pj-mf3k2a');
    expect(mobileRouteForUrl('https://codecast.sh/projects/pj-mf3k2a?tab=tasks')).toBe('/project/pj-mf3k2a');
    expect(mobileRouteForUrl('/goals/in-2')).toBe('/goal/in-2');
    expect(mobileRouteForUrl('https://codecast.sh/initiatives/in-2')).toBe('/goal/in-2');
    expect(mobileRouteForUrl('https://codecast.sh/org/in-2')).toBe('/goal/in-2');
    expect(mobileRouteForUrl('https://codecast.sh/org/pj-mf3k2a')).toBe('/project/pj-mf3k2a');
    // A task opened inside its project is the task.
    expect(mobileRouteForUrl('https://codecast.sh/projects/pj-mf3k2a/ct-12')).toBe('/task/ct-12');
    expect(mobileRouteForUrl('https://codecast.sh/projects')).toBeNull();
  });

  test('a closed picture opens its own screen', () => {
    const token = '0123456789abcdef0123456789abcdef';
    expect(mobileRouteForUrl(`https://codecast.sh/i/${token}`)).toBe(`/picture/${token}`);
    expect(mobileRouteForUrl(`https://codecast.sh/i/${token}0`)).toBeNull();
    expect(mobileRouteForUrl(`https://example.com/i/${token}`)).toBeNull();
  });

  test('a published page opens its screen in the app', () => {
    expect(mobileRouteForUrl('https://codecast.sh/a/my-report')).toBe('/page/my-report');
    expect(mobileRouteForUrl('https://codecast.sh/a/my-report?c=k1')).toBe('/page/my-report?c=k1');
  });

  test('a web settings section with no phone page has no route', () => {
    expect(mobileRouteForUrl('https://codecast.sh/settings/keyboard')).toBeNull();
    expect(mobileRouteForUrl('https://codecast.sh/settings/devices/extra')).toBeNull();
  });

  test('other hosts are never captured', () => {
    expect(mobileRouteForUrl('https://example.com/tasks/ct-1')).toBeNull();
    expect(mobileRouteForUrl('https://evil.com/codecast.sh/tasks/ct-1')).toBeNull();
    expect(mobileRouteForUrl('mailto:hi@example.com')).toBeNull();
    expect(mobileRouteForUrl('not a url')).toBeNull();
  });

  test('a call opens its recording screen, at the moment or lines it names', () => {
    expect(mobileEntityRoute('call', 'cl-117')).toBe('/recording/cl-117');
    expect(mobileEntityRoute('call', 'cl-117@2:30')?.startsWith('/recording/cl-117?t=150')).toBe(true);
    expect(mobileEntityRoute('call', 'cl-117:5-9')).toBe('/recording/cl-117?turns=5-9');
    // A pasted call page link keeps its moment or recap section.
    expect(mobileRouteForUrl('https://codecast.sh/calls/cl-117?t=150')?.startsWith('/recording/cl-117?t=150')).toBe(true);
    expect(mobileRouteForUrl('https://codecast.sh/calls/cl-117?part=topic-2')).toBe('/recording/cl-117?part=topic-2');
  });

  test('a trigger opens its own screen, by short id or Convex id', () => {
    expect(mobileEntityRoute('trigger', 'tr-42')).toBe('/trigger/tr-42');
    expect(mobileRouteForUrl('https://codecast.sh/triggers/tr-42')).toBe('/trigger/tr-42');
    expect(mobileRouteForUrl('https://codecast.sh/triggers?task=tr-42')).toBe('/trigger/tr-42');
    expect(mobileRouteForUrl('https://codecast.sh/triggers')).toBe('/(tabs)/tasks?segment=routines');
  });
});

describe('URL detection', () => {
  const all = (s: string) => s.match(urlPattern()) ?? [];

  test('finds the forms people actually paste', () => {
    expect(all('see https://a.com/x and www.b.org plus mailto:x@y.z')).toEqual([
      'https://a.com/x',
      'www.b.org',
      'mailto:x@y.z',
    ]);
  });

  test('leaves a bare email alone — git@github.com is not a link', () => {
    expect(all('clone git@github.com:ashot/codecast.git')).toEqual([]);
  });

  test('sentence punctuation is prose, not URL', () => {
    const [m] = all('Go to https://example.com/page.');
    expect(m).toBe('https://example.com/page.');
    expect(trimUrlTail(m)).toBe('https://example.com/page');
    expect(trimUrlTail('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
  });
});

describe('shortenUrl', () => {
  test('short URLs are shown whole', () => {
    expect(shortenUrl('https://example.com/x')).toBe('https://example.com/x');
  });

  test('long URLs collapse to host plus a hint of the path', () => {
    const long = 'https://example.com/a/very/long/path/that/keeps/going/and/going/forever';
    expect(shortenUrl(long)).toBe('example.com/a/very/long/path/th…');
  });
});

describe('isMentionStart', () => {
  test('a leading or space-preceded @ is a mention', () => {
    expect(isMentionStart('@ashot ships', 0)).toBe(true);
    expect(isMentionStart('ping @ashot', 5)).toBe(true);
    expect(isMentionStart('(@ashot)', 1)).toBe(true);
  });

  test('an @ inside an address is not', () => {
    const remote = 'git@github.com:ashot/codecast.git';
    expect(isMentionStart(remote, remote.indexOf('@'))).toBe(false);
    const mail = 'write to hi.there@example.com';
    expect(isMentionStart(mail, mail.indexOf('@'))).toBe(false);
  });
});

describe('redirectSystemPath (+native-intent)', () => {
  // Imported lazily so this file keeps working if the route file moves.
  const { redirectSystemPath } = require('../app/+native-intent');

  test('web URLs re-route to their screens', () => {
    expect(redirectSystemPath({ path: 'https://codecast.sh/conversation/abc123', initial: true }))
      .toBe('/session/abc123');
    expect(redirectSystemPath({ path: 'https://codecast.sh/share/doc/1a221088-1fc3-48c8-a814-71119676adf0', initial: false }))
      .toBe('/share/doc/1a221088-1fc3-48c8-a814-71119676adf0');
  });

  test('text pairing links open the native settings panel on launch and while running', () => {
    const { android } = require('../app.json').expo;
    const links = android.intentFilters.find((filter: { autoVerify?: boolean }) => filter.autoVerify);
    for (const host of ['codecast.sh', 'www.codecast.sh']) {
      expect(links.data).toContainEqual({ scheme: 'https', host, path: '/settings/phone' });
      for (const initial of [true, false]) {
        expect(redirectSystemPath({ path: `https://${host}/settings/phone`, initial })).toBe('/settings/phone');
      }
    }
    expect(redirectSystemPath({ path: 'codecast://settings/phone', initial: true })).toBe('/settings/phone');
  });

  test('the app scheme speaks the same vocabulary', () => {
    expect(redirectSystemPath({ path: 'codecast://tasks/ct-4102', initial: false })).toBe('/task/ct-4102');
    expect(redirectSystemPath({ path: 'https://codecast.sh/priorities/pri-60', initial: false })).toBe('/priority/pri-60');
    expect(redirectSystemPath({ path: 'https://codecast.sh/changes?task=ct-9', initial: false })).toBe('/changes?task=ct-9');
    expect(redirectSystemPath({ path: 'codecast://share/abc123def', initial: false })).toBe('/share/abc123def');
  });

  test('everything unrecognized passes through untouched', () => {
    expect(redirectSystemPath({ path: 'codecast://auth/callback', initial: false })).toBe('codecast://auth/callback');
    expect(redirectSystemPath({ path: 'https://codecast.sh/settings/keyboard', initial: false })).toBe('https://codecast.sh/settings/keyboard');
    expect(redirectSystemPath({ path: 'exp://192.168.1.5:8081/--/session/x', initial: true })).toBe('exp://192.168.1.5:8081/--/session/x');
  });

  test('a server link waits on the sign-in screen without connecting', () => {
    const { getPendingServerLink, setPendingServerLink } = require('./pendingServerLink');
    setPendingServerLink(null);
    expect(redirectSystemPath({ path: 'codecast://server?url=https%3A%2F%2Fconvex.example.com', initial: true })).toBe('/auth/login');
    expect(getPendingServerLink()).toBe('https://convex.example.com');
    setPendingServerLink(null);
    expect(redirectSystemPath({ path: 'codecast://server', initial: false })).toBe('codecast://server');
    expect(getPendingServerLink()).toBeNull();
  });
});

describe('pull request links', () => {
  test('both web forms open the phone PR screen', () => {
    expect(mobileRouteForUrl('https://codecast.sh/pr/codecast-sh/codecast/412')).toBe('/pr/codecast-sh/codecast/412');
    expect(mobileRouteForUrl('https://codecast.sh/r/codecast-sh/codecast/pull/412')).toBe('/pr/codecast-sh/codecast/412');
    expect(mobileRouteForUrl('https://github.com/codecast-sh/codecast/pull/412')).toBe('/pr/codecast-sh/codecast/412');
  });
});

describe('commit and deploy links', () => {
  test('a commit opens the phone commit screen from every form', () => {
    expect(mobileEntityRoute('commit', 'codecast-sh/codecast@1a88ee73b')).toBe('/commit/codecast-sh/codecast/1a88ee73b');
    expect(mobileRouteForUrl('https://codecast.sh/commit/codecast-sh/codecast/1a88ee73b26d677374d8bd80da2e95361981359b')).toBe('/commit/codecast-sh/codecast/1a88ee73b26d677374d8bd80da2e95361981359b');
    expect(mobileRouteForUrl('https://github.com/Codecast-sh/codecast/commit/1A88EE73B')).toBe('/commit/codecast-sh/codecast/1a88ee73b');
    expect(mobileEntityRoute('commit', 'not-a-ref')).toBeNull();
  });

  test('a deploy opens the phone deploy screen', () => {
    expect(mobileEntityRoute('deploy', 'dp-1113')).toBe('/deploy/dp-1113');
    expect(mobileRouteForUrl('https://codecast.sh/deploys?deploy=dp-1113')).toBe('/deploy/dp-1113');
    // A run's link names its change beside the deploy; the phone opens that deploy's screen.
    expect(mobileRouteForUrl('/deploys?team=t1&target=web&sha=31ccbb83b1&deploy=dp-9')).toBe('/deploy/dp-9');
  });
});

describe('flow and proposal links', () => {
  test('a flow opens the phone flow screen by its slug, from the reference and the library link', () => {
    expect(mobileEntityRoute('flow', 'flow:change')).toBe('/flow/change');
    expect(mobileEntityRoute('flow', 'Flow:Prove-Implement')).toBe('/flow/prove-implement');
    expect(mobileRouteForUrl('https://codecast.sh/flows?view=flows&item=prove-implement')).toBe('/flow/prove-implement');
    expect(mobileRouteForUrl('/flows?item=change')).toBe('/flow/change');
    expect(mobileEntityRoute('flow', 'flow:-bad')).toBeNull();
    // One repository's own, among several flows of its name.
    expect(mobileRouteForUrl('https://codecast.sh/flows?view=flows&item=change%40union-ai%2Funion-mobile')).toBe('/flow/change%40union-ai%2Funion-mobile');
    expect(mobileEntityRoute('flow', 'flow:change@codecast')).toBe('/flow/change%40codecast');
  });

  test('a proposal opens the phone proposal screen, one change of it in focus', () => {
    expect(mobileEntityRoute('proposal', 'op-55')).toBe('/proposal/op-55');
    expect(mobileEntityRoute('proposal', 'OP-55#3')).toBe('/proposal/op-55?focus=3');
    expect(mobileRouteForUrl('https://codecast.sh/org?proposal=op-55')).toBe('/proposal/op-55');
    expect(mobileRouteForUrl('https://codecast.sh/org?proposal=op-55&focus=3')).toBe('/proposal/op-55?focus=3');
  });
});

describe('change links', () => {
  test('a change opens the phone change screen from its reference, its page and a notification', () => {
    expect(mobileEntityRoute('change', 'CHG-7')).toBe('/change/chg-7');
    expect(mobileRouteForUrl('https://codecast.sh/changes/chg-7')).toBe('/change/chg-7');
    expect(mobileRouteForUrl('/changes/chg-7?tab=code')).toBe('/change/chg-7');
    expect(mobileNotificationRoute({ link: '/changes/chg-7' })).toBe('/change/chg-7');
    expect(mobileNotificationRoute({ entity_type: 'change', entity_id: 'chg-7' })).toBe('/change/chg-7');
  });
  test('the list opens the phone list, and a day of the daily edition neither', () => {
    expect(mobileRouteForUrl('https://codecast.sh/changes')).toBe('/changes');
    // Its filters come along, and nothing else of the address does.
    expect(mobileRouteForUrl('/changes?repo=a%2Fb')).toBe('/changes?repo=a%2Fb');
    expect(mobileRouteForUrl('https://codecast.sh/changes?mine=1&utm=x&task=ct-9#top')).toBe('/changes?mine=1&task=ct-9');
    expect(mobileRouteForUrl('/changes/?mine=')).toBe('/changes');
    expect(mobileRouteForUrl('/changes?d=2026-10-02')).toBeNull();
    expect(mobileRouteForUrl('/changes?story=s_1')).toBeNull();
  });
});

describe('priority links', () => {
  test('a priority opens the phone priority screen from its reference, its page and a notification', () => {
    expect(mobileEntityRoute('priority', 'pri-60')).toBe('/priority/pri-60');
    expect(mobileEntityRoute('priority', 'PRI-60')).toBe('/priority/pri-60');
    expect(mobileRouteForUrl('https://codecast.sh/priorities/pri-60')).toBe('/priority/pri-60');
    expect(mobileRouteForUrl('/priorities/pri-60')).toBe('/priority/pri-60');
    expect(mobileNotificationRoute({ link: '/priorities/pri-60' })).toBe('/priority/pri-60');
  });

  test('a bare pri-N reference is a priority', () => {
    const { entityTypeFromId, isEntityId } = require('@codecast/shared/entities');
    expect(isEntityId('pri-60')).toBe(true);
    expect(entityTypeFromId('pri-60')).toBe('priority');
  });

  test('the priorities list opens the phone list, not a priority', () => {
    expect(mobileRouteForUrl('https://codecast.sh/priorities')).toBe('/priorities');
    expect(mobileRouteForUrl('/priorities/')).toBe('/priorities');
    expect(mobileNotificationRoute({ link: '/priorities' })).toBe('/priorities');
  });
});

describe('source, replay and Ops issue links', () => {
  test('a source opens the phone source screen by short id or name', () => {
    expect(mobileEntityRoute('source', 'src-13')).toBe('/source/src-13');
    expect(mobileRouteForUrl('https://codecast.sh/ops?source=src-13')).toBe('/source/src-13');
    expect(mobileRouteForUrl('https://codecast.sh/ops?source=codecast%20web')).toBe('/source/codecast%20web');
  });

  test('a replay opens the phone replay screen, keeping the moment a link names', () => {
    expect(mobileEntityRoute('replay', 'rp-10706')).toBe('/replay/rp-10706');
    expect(mobileRouteForUrl('https://codecast.sh/ops/replays/rp-10706')).toBe('/replay/rp-10706');
    expect(mobileRouteForUrl('https://codecast.sh/ops/replays/rp-10706?t=83')).toBe('/replay/rp-10706%401%3A23');
    expect(mobileEntityRoute('replay', 'rp-12@1:23')).toBe('/replay/rp-12%401%3A23');
  });

  test('an Ops issue page opens the phone issue screen', () => {
    expect(mobileRouteForUrl('https://codecast.sh/ops/issues/eg-2242')).toBe('/issue/eg-2242');
    expect(mobileRouteForUrl('/ops/issues/eg-2242')).toBe('/issue/eg-2242');
  });

  test('an issue and a metric watch reference open their phone screens', () => {
    expect(mobileEntityRoute('issue', 'eg-2242')).toBe('/issue/eg-2242');
    expect(mobileEntityRoute('metric', 'mw-12')).toBe('/metric/mw-12');
    expect(mobileRouteForUrl('https://codecast.sh/ops/metrics/mw-12')).toBe('/metric/mw-12');
  });
});

describe('mobileNotificationRoute', () => {
  test('a card that must be answered sooner opens the card', () => {
    expect(mobileNotificationRoute({ link: '/decisions/sd-12', entity_type: 'conversation', entity_id: 'c1', conversation_id: 'c1' })).toBe('/decisions/sd-12');
  });

  test('a blocked session opens the session', () => {
    expect(mobileNotificationRoute({ entity_type: 'conversation', entity_id: 'c1', conversation_id: 'c1' })).toBe('/session/c1');
  });

  test('a stored path link opens its native screen', () => {
    expect(mobileNotificationRoute({ link: '/decisions/sd-3816', entity_type: 'task', entity_id: 'abc' })).toBe('/decisions/sd-3816');
    expect(mobileNotificationRoute({ link: '/workflows/runs/jx7run', entity_type: 'task', entity_id: 'abc' })).toBe('/run/jx7run');
    expect(mobileNotificationRoute({ link: 'https://codecast.sh/a/report-x?c=c1', entity_type: 'artifact', entity_id: 'report-x' })).toBe('/page/report-x?c=c1');
  });

  test('entity notifications open their screens, never the web', () => {
    expect(mobileNotificationRoute({ entity_type: 'task', entity_id: 'ct-1' })).toBe('/task/ct-1');
    expect(mobileNotificationRoute({ entity_type: 'chat_channel', entity_id: 'jx7abcdefghijklmnopqrstuvwxyz012', chat_message_id: 'jn7m' }))
      .toBe('/chat/jx7abcdefghijklmnopqrstuvwxyz012?m=jn7m');
    expect(mobileNotificationRoute({ entity_type: 'device', entity_id: 'd1' })).toBe('/settings/devices');
    expect(mobileNotificationRoute({ entity_type: 'machine', entity_id: 'dev-9' })).toBe('/offload/dev-9');
    // A shared_folders notice opens the machine it is about, and the inbox when no machine is known (convex lib/dataSyncNotice.ts).
    expect(mobileNotificationRoute({ entity_type: 'machine', entity_id: '' })).toBe('/(tabs)/inbox');
    expect(mobileNotificationRoute({ entity_type: 'metric_watch', entity_id: 'mw-4' })).toBe('/metric/mw-4');
    expect(mobileNotificationRoute({ entity_type: 'priority', entity_id: 'pri-4' })).toBe('/priority/pri-4');
    expect(mobileNotificationRoute({ entity_type: 'deploy', entity_id: 'dp-2374' })).toBe('/deploy/dp-2374');
    expect(mobileNotificationRoute({ link: '/deploys?deploy=dp-2374', entity_type: 'deploy', entity_id: 'dp-2374' })).toBe('/deploy/dp-2374');
    // A dev push dropped the work: no deploy to open, so the targets screen.
    expect(mobileNotificationRoute({ link: '/deploys' })).toBe('/deploys');
    expect(mobileRouteForUrl('https://codecast.sh/deploys')).toBe('/deploys');
    // Production still paused (deployRollback's reminder): the targets screen, which shows the pause and its Lift,
    // never the rollback deploy its entity names.
    expect(mobileNotificationRoute({ link: '/deploys', entity_type: 'deploy', entity_id: 'dp-2400' })).toBe('/deploys');
    // A target behind main (deployBehind): the targets screen, never the deploy it still runs.
    expect(mobileNotificationRoute({ link: '/deploys?target=box&repo=acme%2Fapp', entity_type: 'deploy', entity_id: 'dp-2401' })).toBe('/deploys');
    expect(mobileNotificationRoute({ entity_type: 'weekly_card', entity_id: '2026-W47' })).toBe('/week?w=2026-W47');
    expect(mobileNotificationRoute({ entity_type: 'passkey', entity_id: 'pk' })).toBe('/passkeys');
    expect(mobileNotificationRoute({ entity_type: 'team', entity_id: 't' })).toBe('/settings/team');
    expect(mobileNotificationRoute({ entity_type: 'org_role', entity_id: 'or-35' })).toBe('/org/or-35');
  });

  test('a session notification opens the session; one with nothing to name opens the inbox', () => {
    expect(mobileNotificationRoute({ conversation_id: 'jx7c6zk' })).toBe('/session/jx7c6zk');
    expect(mobileNotificationRoute({})).toBe('/(tabs)/inbox');
  });

  test('a link with no screen falls back to its entity', () => {
    expect(mobileNotificationRoute({ link: '/somewhere/unknown', entity_type: 'task', entity_id: 'ct-2' })).toBe('/task/ct-2');
  });

  test("an agent's alert (agent_notice) opens its codecast link, else its session, never an outside page", () => {
    const alert = { entity_type: 'conversation', entity_id: 'jx7c6zk', conversation_id: 'jx7c6zk' };
    expect(mobileNotificationRoute(alert)).toBe('/session/jx7c6zk');
    expect(mobileNotificationRoute({ ...alert, link: '/tasks/ct-12' })).toBe('/task/ct-12');
    expect(mobileNotificationRoute({ ...alert, link: 'https://status.example.com/incident/4' })).toBe('/session/jx7c6zk');
  });
});

describe('session subscription notifications', () => {
  test('new messages in a subscribed session open that session', () => {
    expect(mobileNotificationRoute({ conversation_id: 'jx7abc123def' } as any)).toBe(mobileRouteForUrl('/conversation/jx7abc123def'));
    expect(mobileNotificationRoute({ conversation_id: 'jx7abc123def' } as any)).toContain('jx7abc123def');
  });
});
