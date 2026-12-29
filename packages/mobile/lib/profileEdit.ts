/** What a profile field edit saves: the typed value (an emptied field is a real edit, so "" counts), or null when it is
 *  the value the field showed when the edit began. The row can change under an open edit (hiding an address renames a
 *  person, turning it off puts the name back), and saving the value shown at the start would write the old one back. */
export function editedProfileValue(shownAtStart: string | null | undefined, typed: string): string | null {
  const value = typed.trim();
  return value === (shownAtStart ?? '').trim() ? null : value;
}
