import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flatViewSessions, type InboxSession } from '@codecast/web/store/inboxStore';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import { STATUS_VIEW_ORDER, type StatusViewSection } from '@codecast/web/lib/sessionStatus';
import { decisionItems, flatAllItems, flatCountRows, foldedPeek, listHeaderTotal, sectionItems, statusViewItems, withSharedBlockers, type InboxListItem } from './inboxListItems';

const NOW = 1_700_000_000_000;
const id = (tag: string) => tag.padEnd(32, '0');
const PARENT = id('parent');
const TASK = id('task');
const OWNED = id('owned');
const OTHER = id('other');
const row = (_id: string, extra: Record<string, unknown> = {}): InboxSession => ({
  _id,
  session_id: `s-${_id.slice(0, 6)}`,
  user_id: 'me',
  agent_type: 'claude_code',
  title: _id,
  message_count: 6,
  started_at: NOW - 3_600_000,
  updated_at: NOW - 60_000,
  is_idle: true,
  has_pending: false,
  ...extra,
}) as InboxSession;

// A listed card with a Task subagent and a child its session owns, both
// drawn under it in A card each, and a card of its own below.
const parent = row(PARENT, { owners_model: true, owned_by_me: true, updated_at: NOW - 1_000 });
const task = row(TASK, { is_subagent: true, parent_conversation_id: PARENT, updated_at: NOW - 2_000 });
const owned = row(OWNED, { is_subagent: true, parent_conversation_id: PARENT, owners_model: true, owned_by_me: false, owner_session_id: PARENT, updated_at: NOW - 3_000 });
const other = row(OTHER, { updated_at: NOW - 30_000 });
const subsByParent = new Map([[PARENT, [task, owned]]]);
const flat = flatViewSessions([parent, task, other], subsByParent, { mode: 'recent', showSubagents: true, keepSub: () => true });

describe("the phone's flat All run", () => {
  test('lists the subagents under their card', () => {
    expect(flat.map((s) => s._id)).toEqual([PARENT, OWNED, TASK, OTHER]);
  });

  test('marks each row hoisted under its listed card as drawn there', () => {
    const rows = flatAllItems(flat, subsByParent, { collapsed: false, meId: 'me' }).flatMap((item) => (item.kind === 'row' ? [[item.session._id, !!item.underParent] as const] : []));
    expect(rows).toEqual([[PARENT, false], [OWNED, true], [TASK, true], [OTHER, false]]);
  });

  test('a child its session owns adds to no count, as the grouped headers and web leave it out', () => {
    const [header] = flatAllItems(flat, subsByParent, { collapsed: false, meId: 'me' });
    expect(header).toMatchObject({ kind: 'header', section: 'all', label: 'All', count: 3 });
  });

  test('with its card off the list, the open child stands as a card of its own and counts', () => {
    const alone = flatViewSessions([owned, other], subsByParent, { mode: 'recent', showSubagents: false, focusedId: OWNED });
    const items = flatAllItems(alone, subsByParent, { collapsed: false, meId: 'me' });
    expect(items[0]).toMatchObject({ kind: 'header', count: 2 });
    expect(items.some((item) => item.kind === 'row' && item.underParent)).toBe(false);
  });

  test('the Filter counts the cards the run draws: a Task subagent card, never an owned child', () => {
    expect(flatCountRows(flat, subsByParent, 'me').map((s) => s._id)).toEqual([PARENT, TASK, OTHER]);
    const [header] = flatAllItems(flat, subsByParent, { collapsed: false, meId: 'me' });
    expect(header).toMatchObject({ count: flatCountRows(flat, subsByParent, 'me').length });
  });

  test('collapsed, the run is its header alone', () => {
    expect(flatAllItems(flat, subsByParent, { collapsed: true, meId: 'me' }).map((item) => item.kind)).toEqual(['header']);
  });
});

describe("a section's lead cards", () => {
  const card: InboxListItem = { kind: 'node', key: 'blocker:browser:mac', node: null };
  const row = (id: string) => ({ _id: id }) as InboxSession;

  test('draw under the heading, above the rows', () => {
    const items = sectionItems('Needs You', [row('a')], { key: 'needs', collapsed: false, count: 2, lead: [card] });
    expect(items.map((i) => i.key)).toEqual(['h:needs', 'blocker:browser:mac', 'needs:a']);
  });

  test('keep the section when every session sits inside a card', () => {
    expect(sectionItems('Needs You', [], { key: 'needs', collapsed: false, count: 1, lead: [card] }).map((i) => i.key)).toEqual(['h:needs', 'blocker:browser:mac']);
  });

  test('fold away with the section', () => {
    expect(sectionItems('Needs You', [row('a')], { key: 'needs', collapsed: true, lead: [card] }).map((i) => i.key)).toEqual(['h:needs']);
  });
});

describe('a folded section', () => {
  const named = (title: string) => ({ _id: title, title }) as InboxSession;
  const titleOf = (s: InboxSession) => s.title ?? '';

  test('names its first rows and how many more it holds', () => {
    const [header] = sectionItems('Working', [named('Gemini Neon'), named('Notetaker bot'), named('Slack bot'), named('Capture soak')], { key: 'working', collapsed: true, titleOf });
    expect(header).toMatchObject({ kind: 'header', collapsed: true, peek: 'Gemini Neon, Notetaker bot +2', count: 4 });
  });

  test('open, it carries no preview: its rows say it', () => {
    const [header] = sectionItems('Working', [named('Gemini Neon')], { key: 'working', collapsed: false, titleOf });
    expect(header).not.toHaveProperty('peek');
  });

  test('untitled rows are left out of the preview', () => {
    expect(foldedPeek(['', 'Texting agent overhaul', '  '])).toBe('Texting agent overhaul');
    expect(foldedPeek(['A', 'B'])).toBe('A, B');
    expect(foldedPeek([])).toBe('');
  });
});

describe('the Decisions section', () => {
  const session = (id: string) => ({ _id: id, title: id }) as InboxSession;
  const decision = (key: string, conversationId: string, extra: Partial<QueueItem> = {}) => ({ key, conversationId, question: `${key}?`, source: 'decide', options: [], blocking: true, createdAt: 1, ...extra }) as QueueItem;
  const kinds = (items: InboxListItem[]) => items.map((i) => (i.kind === 'row' ? `row:${i.session._id}` : i.kind === 'decision' ? `decision:${i.item.key}` : i.kind === 'header' ? `header:${i.count}` : i.key));
  const draw = (queue: QueueItem[], asking: InboxSession[] = [], collapsed = false) => decisionItems({ queue, asking, collapsed, titleOf: (s) => s.title ?? '' });

  test("lists each decision, then the sessions that asked outside the queue, under web's count: the queue's length", () => {
    // Session a's two decisions stand for it; b asked something the queue does not hold.
    expect(kinds(draw([decision('d1', 'a'), decision('d2', 'a')], [session('a'), session('b')]))).toEqual(['header:2', 'decision:d1', 'decision:d2', 'row:b']);
  });

  test('a terminal prompt is counted with the queue and drawn as its session', () => {
    expect(kinds(draw([decision('p1', 'a', { source: 'permission' })], [session('a')]))).toEqual(['header:1', 'row:a']);
  });

  test('a prompt whose session the inbox files elsewhere is drawn as its own line, so the count never heads an empty section', () => {
    const queue = [decision('p1', 'a', { source: 'permission' }), decision('q1', 'b', { source: 'ask' }), decision('d1', 'c')];
    expect(kinds(draw(queue, [session('b')]))).toEqual(['header:3', 'decision:d1', 'decision:p1', 'row:b']);
    expect(draw([queue[0]], [], true)[0]).toMatchObject({ count: 1, peek: 'p1?' });
  });

  test("a decision a role's lead holds comes after the person's own, and still stands for its session", () => {
    expect(kinds(draw([decision('d2', 'b', { heldByRole: true }), decision('d1', 'a')], [session('a'), session('b')]))).toEqual(['header:2', 'decision:d1', 'decision:d2']);
  });

  test('past a couple, the decisions stack into one line that leads with the first in queue order', () => {
    const items = draw(['d1', 'd2', 'd3', 'd4'].map((k, i) => decision(k, `s${i}`)));
    expect(kinds(items)).toEqual(['header:4', 'decisions:mine']);
    expect(items[1]).toMatchObject({ kind: 'decisions', count: 4, next: { key: 'd1' } });
  });

  test("folds with web's own key, naming what it holds", () => {
    const items = draw([decision('d1', 'a')], [session('b')], true);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ section: 'questions', label: 'Decisions', collapsed: true, peek: 'd1?, b' });
  });

  test('with nothing asked there is no section', () => {
    expect(draw([])).toEqual([]);
  });
});

describe('the status view', () => {
  const section = (key: StatusViewSection) => sectionItems(key, [{ _id: key } as InboxSession], { key, collapsed: false });
  const all = Object.fromEntries([...STATUS_VIEW_ORDER].reverse().map((key) => [key, section(key)])) as Record<StatusViewSection, InboxListItem[]>;
  const drawn = statusViewItems(all).flatMap((i) => (i.kind === 'header' ? [i.section] : []));

  test('draws Pinned above Needs You', () => {
    expect(drawn.indexOf('pinned')).toBeLessThan(drawn.indexOf('needs_input'));
  });

  test("draws its sections in the order web's panel does", () => {
    const panel = readFileSync(join(import.meta.dir, '../../web/components/GlobalSessionPanel.tsx'), 'utf8');
    const status = panel.slice(panel.indexOf('<InboxDecisionQueue\n'));
    const web = ['questions', ...[...status.matchAll(/\bkey: "(\w+)", floor: true|\bkey: "(\w+)",\s+floor: true/g)].map((m) => m[1] ?? m[2])];
    expect(drawn).toEqual(web as StatusViewSection[]);
  });

  test("a shared blocker card counts once, in place of its sessions, in Needs You's count", () => {
    const blocked = (id: string) => ({ _id: id, title: id, shared_blocker: { key: 'browser:mac', kind: 'browser', device_name: 'mac' } }) as unknown as InboxSession;
    const items = withSharedBlockers([blocked('x'), blocked('y'), { _id: 'c' } as InboxSession], undefined, () => null, (rows, count, lead) => sectionItems('Needs You', rows, { key: 'needs_input', collapsed: false, count, lead }));
    expect(items[0]).toMatchObject({ kind: 'header', count: items.length - 1 });
  });
});

describe('the number beside the title', () => {
  test('is what the headings add up to, whatever is folded', () => {
    const s = (id: string) => ({ _id: id }) as InboxSession;
    const items = [
      ...sectionItems('Done', [s('a'), s('b')], { key: 'done', collapsed: true, count: 8 }),
      ...sectionItems('Working', [s('c')], { key: 'working', collapsed: false, count: 4 }),
    ];
    expect(listHeaderTotal(items)).toBe(12);
  });
});
