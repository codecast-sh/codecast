import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// MarkdownRenderer cannot be loaded by bun (it reaches the store and Convex),
// so what keeps an issue address a link inside the paragraph, and never a card
// of its own, is read from the source. The link itself is tested where it is
// made (components/tasks/IssueLink.test.tsx).
const source = readFileSync(join(import.meta.dir, '../components/MarkdownRenderer.tsx'), 'utf8');

describe('an issue address in a message', () => {
  test('alone on its line it is not a card: the paragraph draws the link', () => {
    const solo = source.slice(source.indexOf('function soloReference'), source.indexOf('function SoloRefCard'));
    expect(solo).toContain('if (parseIssueLink(url)) return null;');
    expect(solo.indexOf('parseIssueLink(url)')).toBeLessThan(solo.indexOf('linkedEntity(url)'));
  });

  test('a bare address and a link node both go through runOrLink, which draws the issue', () => {
    expect(source.match(/runOrLink\(url, link, k\)/g)?.length).toBe(1);
    // A named link hands over its plain words, so a screen reader hears them and not only the tracker.
    expect(source.match(/runOrLink\(node\.url, link, k, plainText\(node\)\)/g)?.length).toBe(1);
    expect(readFileSync(join(import.meta.dir, '../components/DeployRunRefs.tsx'), 'utf8')).toContain('parseIssueLink(url)');
  });
});
