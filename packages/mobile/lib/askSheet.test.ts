import { describe, expect, test } from 'bun:test';
import type { SideAnswerRow } from '@codecast/shared/contracts';
import { askCiteTarget } from '@codecast/web/lib/askSession';
import { parseMarkdown } from './markdown';
import { askEntries, canAsk, draftAfterRefusal, newestSignature } from './askSheet';

const row = (o: Partial<SideAnswerRow> & { client_id: string }): SideAnswerRow => ({
  _id: `id-${o.client_id}`,
  conversation_id: 'c1',
  question: 'what changed?',
  status: 'answered',
  created_at: 1000,
  ...o,
});

describe('askEntries', () => {
  test('an answered row carries its markdown with every resolved citation as a chip link', () => {
    const [entry] = askEntries([row({ client_id: 'a', answer: 'It fixed auth (msg 12) and more (msg 40).', citations: [{ line: 12, message_id: 'm12' }] })], 2000);
    expect(entry.view.kind).toBe('answered');
    expect(entry.markdown).toContain('[msg 12](#ask-cite-m12)');
    // An unresolved citation stays plain text, so no chip points nowhere.
    expect(entry.markdown).toContain('(msg 40)');
    expect(entry.markdown).not.toContain('ask-cite-undefined');
    expect(askCiteTarget('#ask-cite-m12')).toBe('m12');
  });

  test("the phone's markdown parser reads each chip link back to its message", () => {
    const [entry] = askEntries([row({ client_id: 'p', answer: 'Started in msg 3-5, then msg 9.', citations: [{ line: 3, message_id: 'm3' }, { line: 9, message_id: 'm9' }] })], 2000);
    const links: string[] = [];
    const walk = (n: any) => { if (n.type === 'link') links.push(askCiteTarget(n.url) ?? 'not a chip'); (n.children ?? []).forEach(walk); };
    walk(parseMarkdown(entry.markdown!));
    expect(links).toEqual(['m3', 'm9']);
  });

  test('a pending row waits, and a row pending past the server bound reads as failed', () => {
    const pending = row({ client_id: 'p', status: 'pending', created_at: 1000 });
    expect(askEntries([pending], 2000)[0].view.kind).toBe('pending');
    expect(askEntries([pending], 1000 + 11 * 60 * 1000)[0].view.kind).toBe('failed');
  });

  test('a failed question asked again shows once, as its retry', () => {
    const failed = row({ client_id: 'f', status: 'failed', error_code: 'MODEL_FAILED', created_at: 1000 });
    const retry = row({ client_id: 'r', status: 'pending', created_at: 1500 });
    expect(askEntries([failed, retry], 2000).map((e) => e.key)).toEqual(['r']);
  });

  test('a long session flags the middle it did not read', () => {
    const [entry] = askEntries([row({ client_id: 'u', answer: 'ok', citations: [], unread: { after: 10, before: 90 } })], 2000);
    expect(entry.partial).toBe(true);
    expect(askEntries([row({ client_id: 'v', answer: 'ok' })], 2000)[0].partial).toBe(false);
  });
});

describe('the box', () => {
  test('an empty or blank question cannot be asked', () => {
    expect(canAsk('')).toBe(false);
    expect(canAsk('  \n ')).toBe(false);
    expect(canAsk('why?')).toBe(true);
  });

  test('a refused question returns to the box unless something new was typed', () => {
    expect(draftAfterRefusal('', 'why?')).toBe('why?');
    expect(draftAfterRefusal('another', 'why?')).toBe('another');
  });

  test('the list follows the newest row when it is added or settles', () => {
    const pending = askEntries([row({ client_id: 'n', status: 'pending', created_at: 1000 })], 1100);
    const answered = askEntries([row({ client_id: 'n', answer: 'x' })], 1100);
    expect(newestSignature([])).toBe('');
    expect(newestSignature(pending)).not.toBe(newestSignature(answered));
  });
});
