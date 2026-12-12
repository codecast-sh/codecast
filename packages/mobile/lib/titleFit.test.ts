import { describe, expect, test } from 'bun:test';
import { badgeFit, nameFloor, nameMinWidth } from './titleFit';

describe('the filtered title', () => {
  test('the name keeps its first twelve characters, or all of a shorter one', () => {
    expect(nameFloor('Webhook reliability')).toBe('Webhook reli…');
    expect(nameFloor('billing')).toBe('billing');
    expect(nameFloor('twelve chars')).toBe('twelve chars');
  });

  test('the floor holds unless the count and ⊗ would then leave the header', () => {
    // title 300 = name 240 + count, ⊗ and gaps 60; floor 150
    expect(nameMinWidth(250, 300, 240, 150)).toBe(150);
    expect(nameMinWidth(200, 300, 240, 150)).toBe(140);
  });

  test('the badge gives way first: whole, then its count, then gone', () => {
    const badge = { full: 90, count: 24 };
    expect(badgeFit(300, 200, badge, 8)).toBe('full');
    expect(badgeFit(240, 200, badge, 8)).toBe('count');
    expect(badgeFit(220, 200, badge, 8)).toBe('none');
  });
});
