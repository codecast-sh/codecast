import { describe, expect, test } from 'bun:test';
import { repoGlyphChoice, repoMarkSpec } from './repoIconMark';
import { repoIconView } from '@codecast/shared/contracts/repoIcon';

describe('repoMarkSpec', () => {
  test('each view draws as itself', () => {
    expect(repoMarkSpec({ kind: 'guess', storageId: 'guessobject1' })).toEqual({ kind: 'image', storageId: 'guessobject1' });
    expect(repoMarkSpec({ kind: 'pick', icon: { kind: 'glyph', icon: 'flame' } as never })).toEqual({ kind: 'glyph', icon: 'flame' });
    expect(repoMarkSpec({ kind: 'pick', icon: { kind: 'emoji', emoji: '🚀' } as never })).toEqual({ kind: 'emoji', emoji: '🚀' });
    expect(repoMarkSpec({ kind: 'pick', icon: { kind: 'image', storageId: 'abc123def456' } as never })).toEqual({ kind: 'image', storageId: 'abc123def456' });
  });
  test('no icon draws nothing, so the row keeps its dot', () => {
    expect(repoMarkSpec(null)).toBeNull();
    expect(repoMarkSpec(undefined)).toBeNull();
  });
  test('it follows the stored row: a guess is its storage object, a pick wins, letter is no mark', () => {
    const view = (row: { choice?: string; guess_image?: string }) => repoMarkSpec(repoIconView(row) as never);
    expect(view({ choice: 'guess', guess_image: 'guessobject1' })).toEqual({ kind: 'image', storageId: 'guessobject1' });
    expect(view({ choice: 'emoji:🚀', guess_image: 'guessobject1' })).toEqual({ kind: 'emoji', emoji: '🚀' });
    expect(view({ choice: 'letter', guess_image: 'guessobject1' })).toBeNull();
    expect(view({ choice: 'guess' })).toBeNull();
  });
});

describe('repoGlyphChoice', () => {
  test('picking a glyph stores it, and picking it again goes back to the guess', () => {
    expect(repoGlyphChoice('zap')).toBe('glyph:zap');
    expect(repoGlyphChoice('')).toBe('guess');
  });
});
