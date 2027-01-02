// A modal over a conversation hides the Stop pill of a read-aloud and takes every
// press, so every Modal goes through components/CoverModal, which stops the voice
// while it is up. This class of bug came back three times by being fixed view by
// view: the guard reads the source instead.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dir, '..', '..');

/** Files that may use React Native's Modal themselves, each with why. */
const ALLOWED: Record<string, string> = {
  'components/CoverModal.tsx': 'the wrapper itself',
  'components/PopupHost.tsx': 'applies the rule itself: the menu that holds Stop for the reply being read leaves the voice going, every other popup stops it',
  'app/(tabs)/tasks.tsx': 'a tab screen: no conversation is under it',
  'components/settings/VaultPage.tsx': 'a settings page: no conversation is under it',
  'components/inbox/InboxControls.tsx': 'the inbox tab: no conversation is under it',
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

const USES_MODAL = /<Modal\b|import\s*\{[^}]*\bModal\b[^}]*\}\s*from\s*['"]react-native['"]/;
const users = ['app', 'components', 'lib', 'hooks'].flatMap((d) => {
  try {
    return sources(join(root, d));
  } catch {
    return [];
  }
}).filter((p) => USES_MODAL.test(readFileSync(p, 'utf8'))).map((p) => relative(root, p));

test('no file draws React Native\'s Modal except the wrapper and the listed ones', () => {
  expect(users.filter((p) => !(p in ALLOWED))).toEqual([]);
});

test('every listed file still uses Modal, so the list does not go stale', () => {
  expect(Object.keys(ALLOWED).filter((p) => !users.includes(p))).toEqual([]);
});

test('the wrapper stops the voice while it is up', () => {
  const text = readFileSync(join(root, 'components/CoverModal.tsx'), 'utf8');
  expect(text).toContain('useReadAloudCover(props.visible ?? true)');
});
