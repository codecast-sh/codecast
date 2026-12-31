// The new-session sheet's temporary switch (web: the composer's switch of the same words). Off by default. On, the session is made
// temporary once its create lands, and the row says what that means: "Delete after 1 hour idle".
import { NewSessionSwitchRow } from './NewSessionSwitchRow';
import { useTemporaryDeleteWords } from '@codecast/web/hooks/useTemporarySessions';
import './temporaryControls'; // registers the alert a refused mark after the create shows (the phone has no toaster)

export function NewSessionTemporaryRow({ value, onValueChange }: { value: boolean; onValueChange: (on: boolean) => void }) {
  // The row says when the session is deleted, from the person's own idle limit: "Delete after 1 hour idle".
  const words = useTemporaryDeleteWords();
  return <NewSessionSwitchRow label={words} value={value} onValueChange={onValueChange} testID="new-session-temporary" />;
}
