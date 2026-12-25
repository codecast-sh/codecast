// Apple allows plans to be sold in the iPhone app only through its own in-app
// purchase, which the app has none of (lib/planSales). So on iOS the Plan page
// shows the person's plan with no price and no way to buy, change or ask for
// one, even while the server can take payments. Android keeps all of it.
import { beforeAll, beforeEach, expect, mock, test } from 'bun:test';
import React from 'react';
import { PLANS } from '@codecast/shared/contracts/assistant';

const host = (name: string) => name;
const Platform = { OS: 'ios' };
let billing: Record<string, unknown>;
let billingReads = 0;
const opened: string[] = [];

mock.module('react-native', () => ({ Platform, View: host('View'), Pressable: host('Pressable'), StyleSheet: { hairlineWidth: 1, create: (s: unknown) => s } }));
mock.module('expo-router', () => ({ router: { push: () => {} } }));
mock.module('@expo/vector-icons/Feather', () => ({ default: host('Feather') }));
mock.module('react-native-reanimated', () => ({ default: { View: host('View') }, FadeIn: { duration: () => undefined } }));
mock.module('react-native-svg', () => ({ default: host('Svg'), Defs: host('Defs'), Pattern: host('Pattern'), Rect: host('Rect') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
mock.module('@/components/settings/SettingsUI', () => ({
  SettingsScroll: host('Scroll'),
  SettingsGroup: ({ title, footnote, children }: any) => React.createElement('Group', null, title, children, footnote),
}));
mock.module('@/lib/links', () => ({ openLink: async (url: string) => { opened.push(url); }, openWebPage: async (url: string) => { opened.push(url); } }));
mock.module('./hostedTheme', () => ({ HOSTED_RADIUS_SM: 8, useHostedTheme: () => ({ c: {}, s: {} }) }));
mock.module('./HostedUI', () => ({
  Callout: ({ children }: any) => React.createElement('Callout', null, children),
  HostedButton: ({ label, onPress }: any) => React.createElement('Button', { onPress }, label),
  HostedRow: ({ children }: any) => React.createElement('Row', null, children),
  Pill: ({ label }: any) => React.createElement('Pill', null, label),
}));
mock.module('@codecast/web/components/simple/billing', () => ({ useBilling: () => { billingReads++; return billing; } }));
mock.module('@codecast/web/components/simple/usePlanFigures', () => ({
  planDay: () => 'January 1',
  usePlanMeter: () => ({}),
  usePlanFigures: () => ({
    wallet: { billing_account: true }, known: true, plan: PLANS.free, month: PLANS.free.included_usd,
    figures: { used_usd: 0, reserved_usd: 0, cap_usd: PLANS.free.included_usd, topup_usd: 0 },
    fill: { used: 0, held: 0 }, full: false, resets: 'January 1',
    upgrades: new Set(Object.values(PLANS).map((p) => p.id).filter((id) => id !== 'free')),
    names: new Map(), lines: [], history: [],
  }),
}));

let TestRenderer: typeof import('react-test-renderer');
let PlanPage: typeof import('./PlanPage').PlanPage;
beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  ({ PlanPage } = await import('./PlanPage'));
});
beforeEach(() => { billingReads = 0; opened.length = 0; });

const OPEN = { known: true, available: true, plans: ['plus', 'pro'], topup: true, busy: false, error: null, checkout: async () => {}, manage: async () => {} };
const CLOSED = { ...OPEN, available: false, plans: [], topup: false };

function page(os: string, state: Record<string, unknown>) {
  Platform.OS = os;
  billing = state;
  let tree!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { tree = TestRenderer.create(<PlanPage />); });
  const words = (node: any): string => typeof node === 'string' ? node : Array.isArray(node) ? node.map(words).join(' ') : node ? words(node.children) : '';
  const controls = tree.root.findAll((n) => typeof n.type === 'string' && typeof n.props.onPress === 'function');
  return { text: words(tree.toJSON()), controls: controls.length };
}

test.each([['open', OPEN], ['closed', CLOSED]])('iPhone, payments %s: the plan, no price, nothing to press', (_name, state) => {
  const { text, controls } = page('ios', state);
  expect(text).toContain(PLANS.free.label);
  expect(text).not.toMatch(/\$|upgrade|write to us|ask us|move to|billing|extra credit|a month on/i);
  for (const p of Object.values(PLANS)) if (p.id !== 'free') expect(text).not.toMatch(new RegExp(`\\b${p.label}\\b`));
  expect(controls).toBe(0);
  expect(billingReads).toBe(0);
});

test('Android keeps prices, checkout, billing and extra credit', () => {
  const { text, controls } = page('android', OPEN);
  expect(text).toContain(`$${PLANS.plus.price_usd}`);
  expect(text).toMatch(/Move to .*Manage billing.*Add \$/s);
  expect(controls).toBeGreaterThan(0);
});

test('Android with payments closed still offers to ask', () => {
  expect(page('android', CLOSED).text).toMatch(/write to us.*Ask us to move you to/s);
});
