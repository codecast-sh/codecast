// React Native's KeyboardAvoidingView can leave a composer behind the keyboard
// after a return to the app (components/KeyboardAvoidingView says how), so every
// screen uses ours. The guard reads the source, as modalGuard does.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const IMPORTS_NATIVE = /import\s*\{[^}]*\bKeyboardAvoidingView\b[^}]*\}\s*from\s*['"]react-native['"]/;

test('only our wrapper imports React Native\'s KeyboardAvoidingView', () => {
  const users = [...new Bun.Glob('{app,components,lib,hooks}/**/*.{ts,tsx}').scanSync(root)]
    .filter((p) => !/\.test\.tsx?$/.test(p) && IMPORTS_NATIVE.test(readFileSync(join(root, p), 'utf8')));
  expect(users).toEqual(['components/KeyboardAvoidingView.tsx']);
});
