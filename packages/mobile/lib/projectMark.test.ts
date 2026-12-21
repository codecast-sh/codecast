import { describe, expect, test } from 'bun:test';
import { projectIdOfSection, projectMarkSpec } from './projectMark';

const palette = { cyan: '#0cc', orange: '#f80', red: '#f00' };
const hashed = (t: string) => `hash(${t})`;

describe('projectMarkSpec', () => {
  test('each kind of icon is drawn in the project color', () => {
    expect(projectMarkSpec({ icon: 'glyph:flame', color: 'orange', title: 'A' }, palette, hashed)).toEqual({ kind: 'glyph', icon: 'flame', color: '#f80' });
    expect(projectMarkSpec({ icon: 'emoji:🚀', color: 'cyan' }, palette, hashed)).toEqual({ kind: 'emoji', emoji: '🚀', color: '#0cc' });
    expect(projectMarkSpec({ icon: 'img:abc123def456', title: 'A' }, palette, hashed)).toEqual({ kind: 'image', storageId: 'abc123def456', color: 'hash(A)' });
  });

  test('no icon, or one that does not parse, is the default diamond', () => {
    for (const icon of [undefined, null, '', 'rocket', 'glyph:nope', 'svg:<svg/>', 'emoji:abc', `emoji:${'→'.repeat(16)}`, `emoji:${'🚀'.repeat(8)}`]) {
      expect(projectMarkSpec({ icon, color: 'red', title: 'A' }, palette, hashed)).toEqual({ kind: 'default', color: '#f00' });
    }
  });

  test('a color the palette does not know falls to the title hash', () => {
    expect(projectMarkSpec({ icon: 'glyph:star', color: 'plaid', title: 'Zed' }, palette, hashed)).toEqual({ kind: 'glyph', icon: 'star', color: 'hash(Zed)' });
  });
});

describe('projectIdOfSection', () => {
  test('a project group of the By project and By goal lenses names its project', () => {
    expect(projectIdOfSection('project_project:abc')).toBe('abc');
    expect(projectIdOfSection('goal_project:abc')).toBe('abc');
  });
  test('any other section is not a project', () => {
    for (const s of ['needs_you', 'project_goal:abc', 'goal_goal:abc', 'projectproj_repo', 'reports_x', '']) expect(projectIdOfSection(s)).toBeNull();
  });
});
