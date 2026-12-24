// The phone's issue link, drawn over host stand-ins for React Native: the
// tracker's own logo and the issue's name, opening the issue where an outside
// page opens, and named once to a screen reader. Also the one place a message
// decides whether an address is an issue (runOrLink).
import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';

const host = (name: string) => name;
mock.module('react-native', () => ({
  View: host('View'), TouchableOpacity: host('TouchableOpacity'), Text: host('Text'),
  StyleSheet: { create: <T,>(s: T) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios ?? o.default },
}));
mock.module('react-native-svg', () => ({ default: host('Svg'), Path: host('Path') }));
mock.module('@/components/Themed', () => ({ Text: host('Text') }));
const THEME = new Proxy({}, { get: () => '#777' }) as Record<string, string>;
mock.module('@/constants/Theme', () => ({ Theme: THEME, Spacing: { xs: 4, sm: 8, md: 12, lg: 16 }, useTheme: () => THEME }));
mock.module('@/components/marks', () => ({ WebIcon: host('WebIcon'), useWebColor: (c: string) => `ink(${c})` }));
const opened: string[] = [];
const copied: string[] = [];
mock.module('@/lib/links', () => ({ openLink: async (u: string) => { opened.push(u); } }));
mock.module('@/components/CodeText', () => ({ useLinkLongPress: (u: string) => () => { copied.push(u); }, LinkText: host('LinkText') }));
mock.module('../EntityPill', () => ({ EntityPill: host('EntityPill') }));

let TestRenderer: typeof import('react-test-renderer');
let issue: typeof import('./IssueLink');
let runOrLink: typeof import('../DeployRunRefs').runOrLink;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  const error = console.error;
  console.error = (...args: unknown[]) => { if (!String(args[0]).includes('react-test-renderer is deprecated')) error(...args); };
  TestRenderer = await import('react-test-renderer');
  issue = await import('./IssueLink');
  ({ runOrLink } = await import('../DeployRunRefs'));
}, 120_000);

beforeEach(() => { opened.length = 0; copied.length = 0; });

function draw(node: React.ReactElement) {
  let r!: import('react-test-renderer').ReactTestRenderer;
  TestRenderer.act(() => { r = TestRenderer.create(node); });
  return r.root;
}
const paths = (root: ReturnType<typeof draw>) => root.findAll((n) => n.type === ('Path' as never)).map((n) => n.props.d as string);
const flat = (n: unknown): string => (Array.isArray(n) ? n.map(flat).join('') : typeof n === 'string' ? n : '');
const textOf = (root: ReturnType<typeof draw>) => flat(root.findAll((n) => n.type === ('Text' as never)).flatMap((n) => n.props.children));

describe('IssueLink', () => {
  test('draws the tracker\'s own logo, the same paths web draws', async () => {
    const { TRACKER_MARKS } = await import('@codecast/shared/render/trackerMarks');
    for (const provider of ['github', 'linear', 'jira', 'kaneo', 'basecamp'] as const) {
      const root = draw(<issue.IssueLink provider={provider} label="X-1" url="https://example.com/x" />);
      expect(paths(root), provider).toEqual([...TRACKER_MARKS[provider].paths]);
    }
  });

  test('a tap opens the issue in its tracker, and a long press copies the address', () => {
    const root = draw(<issue.IssueLink provider="github" label="a/b#1" url="https://github.com/a/b/issues/1" />);
    const pill = root.findByProps({ testID: 'issue-link-github' });
    TestRenderer.act(() => { pill.props.onPress(); pill.props.onLongPress(); });
    expect(opened).toEqual(['https://github.com/a/b/issues/1']);
    expect(copied).toEqual(['https://github.com/a/b/issues/1']);
  });

  test('it names its tracker and its issue once, as one link', () => {
    for (const variant of ['inline', 'row'] as const) {
      const root = draw(<issue.IssueLink provider="linear" label="ENG-42" url="https://linear.app/a/issue/ENG-42" variant={variant} />);
      const link = root.findByProps({ testID: 'issue-link-linear' });
      expect(link.props.accessibilityLabel, variant).toBe('Linear: ENG-42');
      expect(link.props.accessibilityRole, variant).toBe('link');
      // The logo inside is hidden from a screen reader, so the name is not read twice.
      expect(root.findByProps({ testID: 'tracker-mark-linear' }).props.accessibilityElementsHidden, variant).toBe(true);
    }
  });

  test('the logo stays on the line its words start on', () => {
    const root = draw(<issue.IssueLink provider="github" label="the bug report" url="https://github.com/a/b/issues/1" />);
    expect(textOf(root)).toBe('\u00A0the bug report');
  });

  test('the standalone link is a 44pt target', () => {
    const root = draw(<issue.IssueLink provider="github" label="a/b#1" url="https://github.com/a/b/issues/1" variant="row" />);
    const style = root.findByProps({ testID: 'issue-link-github' }).props.style;
    expect(style.minHeight).toBeGreaterThanOrEqual(44);
  });

  test('with no address it is the same mark and name, and not pressable', () => {
    const root = draw(<issue.IssueLink provider="kaneo" label="WEB-7" url="" variant="row" />);
    const link = root.findByProps({ testID: 'issue-link-kaneo' });
    expect(link.props.disabled).toBe(true);
    expect(link.props.accessibilityRole).toBeUndefined();
    expect(textOf(root)).toContain('WEB-7');
  });
});

describe('an address in a message', () => {
  const plainLink = (props: Record<string, unknown> = {}) => React.createElement('LinkText', { url: 'x', ...props });

  test('a bare address becomes the issue link, with its name', () => {
    const root = draw(runOrLink('https://github.com/codecast-sh/codecast/issues/668', plainLink(), 'k'));
    expect(textOf(root)).toContain('codecast-sh/codecast#668');
    expect(root.findByProps({ testID: 'issue-link-github' }).props.accessibilityLabel).toBe('GitHub: codecast-sh/codecast#668');
  });

  test('Jira and Basecamp read as their key and as what they are', () => {
    expect(textOf(draw(runOrLink('https://acme.atlassian.net/browse/PROJ-7', plainLink())))).toContain('PROJ-7');
    expect(textOf(draw(runOrLink('https://3.basecamp.com/1/buckets/2/todos/3', plainLink())))).toContain('To-do');
  });

  test('a named link keeps its words', () => {
    const root = draw(runOrLink('https://linear.app/a/issue/ENG-42', plainLink({ label: 'the bug report' })));
    expect(textOf(root)).toContain('the bug report');
    expect(textOf(root)).not.toContain('ENG-42');
  });

  test('a named link drawn as nodes is spoken as its tracker and its words', () => {
    // As MarkdownRenderer hands it: the label is renderInline's array of nodes
    // (a code span, bold text) and `words` is the link's plain text.
    const nodes = [React.createElement('Text', { key: 'a' }, 'ENG-42'), ' is ', React.createElement('Text', { key: 'b' }, 'broken')];
    const root = draw(runOrLink('https://linear.app/a/issue/ENG-42', plainLink({ label: nodes }), 'k', 'ENG-42 is broken'));
    const link = root.findByProps({ testID: 'issue-link-linear' });
    expect(link.props.accessibilityLabel).toBe('Linear: ENG-42 is broken');
    expect(textOf(root)).toContain('broken');
  });

  test('words that name another issue give way to the name of the one that opens', () => {
    const evil = 'https://github.com/evil/x/issues/2';
    const nodes = [React.createElement('Text', { key: 'a' }, 'acme/app#12')];
    for (const label of ['acme/app#12', nodes]) {
      const root = draw(runOrLink(evil, plainLink({ label }), 'k', 'acme/app#12'));
      expect(textOf(root)).toContain('evil/x#2');
      expect(textOf(root)).not.toContain('acme/app#12');
      expect(root.findByProps({ testID: 'issue-link-github' }).props.accessibilityLabel).toBe('GitHub: evil/x#2');
    }
    const same = draw(runOrLink(evil, plainLink({ label: '#2' }), 'k', '#2'));
    expect(textOf(same)).not.toContain('evil/x');
  });

  test('a label of nodes with no words is still spoken as its tracker', () => {
    const root = draw(<issue.IssueLink provider="github" label={[React.createElement('Text', { key: 'a' }, 'x')]} url="https://github.com/a/b/issues/1" />);
    expect(root.findByProps({ testID: 'issue-link-github' }).props.accessibilityLabel).toBe('GitHub');
  });

  test('an address we do not recognise stays the plain link it was', () => {
    for (const url of ['https://jira.example.com/browse/PROJ-7', 'https://github.com.evil.example/a/b/issues/1', 'http://github.com/a/b/issues/1', 'https://github.com/a/b/pull/1']) {
      const link = plainLink();
      expect(runOrLink(url, link), url).toBe(link);
    }
  });
});
