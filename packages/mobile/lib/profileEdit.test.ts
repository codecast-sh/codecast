import { describe, expect, test } from 'bun:test';
import { editedProfileValue } from './profileEdit';

describe('editedProfileValue', () => {
  test('a field left as it was shown saves nothing, so a name the server changed meanwhile stays', () => {
    expect(editedProfileValue('Teammate', 'Teammate')).toBeNull();
    expect(editedProfileValue('Teammate', '  Teammate ')).toBeNull();
    expect(editedProfileValue(undefined, '')).toBeNull();
    expect(editedProfileValue(null, '  ')).toBeNull();
  });

  test('a typed value saves, an emptied field included', () => {
    expect(editedProfileValue('Teammate', 'Mia Cole')).toBe('Mia Cole');
    expect(editedProfileValue('Teammate', ' Mia ')).toBe('Mia');
    expect(editedProfileValue('A bio', '')).toBe('');
    expect(editedProfileValue(undefined, 'new')).toBe('new');
  });
});
