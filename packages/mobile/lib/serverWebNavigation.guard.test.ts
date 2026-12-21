import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const mobile = join(import.meta.dir, '..');
const serverWebViews = ['components/PageEmbed.tsx', 'app/page/[slug].tsx'];

describe('server WebView navigation', () => {
  test.each(serverWebViews)('%s guards injected source headers with the exact-origin helper', (file) => {
    const source = readFileSync(join(mobile, file), 'utf8');
    expect(source).toContain('source={serverWebSource(src)}');
    expect(source).toContain('onShouldStartLoadWithRequest');
    expect(source).toContain('serverWebNavigationAllowed(src, req)');
  });
});
