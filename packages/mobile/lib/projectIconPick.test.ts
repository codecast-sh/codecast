import { describe, expect, test } from 'bun:test';
import { PROJECT_ICON_MAX_BYTES } from '@codecast/shared/contracts/projectIcon';
import { pickedIconProblem } from './projectIconPick';

describe('pickedIconProblem', () => {
  test('a small raster file passes', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) expect(pickedIconProblem({ size: 4000, mime })).toBeNull();
  });
  test('an SVG and an empty file do not', () => {
    expect(pickedIconProblem({ size: 400, mime: 'image/svg+xml' })).not.toBeNull();
    expect(pickedIconProblem({ size: 0, mime: 'image/png' })).not.toBeNull();
  });
  test('a photo over the cap says its size, the limit and to pick a smaller image', () => {
    const problem = pickedIconProblem({ size: 1500 * 1024, mime: 'image/jpeg' });
    expect(problem).toContain('1500 KB');
    expect(problem).toContain('256 KB');
    expect(problem).toMatch(/pick a smaller image/i);
    expect(pickedIconProblem({ size: PROJECT_ICON_MAX_BYTES + 1, mime: 'image/jpeg' })).toMatch(/pick a smaller image/i);
    expect(pickedIconProblem({ size: PROJECT_ICON_MAX_BYTES, mime: 'image/jpeg' })).toBeNull();
  });
});
