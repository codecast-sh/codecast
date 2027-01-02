// The new-session sheet's Ephemeral switch (web: the last row of who sees the session). Off by default. On, the session is made temporary
// once its create lands, and a line under the name says what that means, from the person's own idle limit: "Delete after 1 hour idle".
import { NewSessionSwitchRow } from './NewSessionSwitchRow';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { useTemporaryDeleteWords } from '@codecast/web/hooks/useTemporarySessions';
import './temporaryControls'; // registers the alert a refused mark after the create shows (the phone has no toaster)

export function NewSessionTemporaryRow({ value, onValueChange }: { value: boolean; onValueChange: (on: boolean) => void }) {
  const { t } = useI18n();
  const words = useTemporaryDeleteWords();
  return <NewSessionSwitchRow label={t('Ephemeral')} detail={words} value={value} onValueChange={onValueChange} divider={false} testID="new-session-temporary" />;
}
