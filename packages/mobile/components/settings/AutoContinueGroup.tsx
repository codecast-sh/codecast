import { useInboxStore } from '@codecast/web/store/inboxStore';
import { appAlert } from '@/lib/popups';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Tell a session that stops with work left to continue, once per message from its person (users.auto_continue_stalled,
 * off until turned on; convex lib/recoverQuietTurn.ts). It starts agents by itself, so turning it on asks first.
 */
export function AutoContinueGroup() {
  const on = useInboxStore((s) => (s.currentUser as any)?.auto_continue_stalled === true);
  const set = useInboxStore((s) => s.setAutoContinueStalled);
  return (
    <SettingsGroup title="Stalled sessions">
      <ToggleRow
        label="Continue stalled sessions"
        description="When a session stops with work left, tell it once to go on. If it stops again, it goes to Needs You."
        value={on}
        onValueChange={(next) => {
          if (!next) return set(false);
          appAlert('Continue stalled sessions?', 'One message to a stalled session for each message from you. It skips open questions and sessions you stopped, and uses your agent accounts.', [
            { text: 'Not now', style: 'cancel' },
            { text: 'Turn on', onPress: () => set(true) },
          ]);
        }}
      />
    </SettingsGroup>
  );
}
