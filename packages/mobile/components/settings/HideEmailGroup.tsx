import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Keep this person's email from teammates (users.hide_email, off until turned on; convex lib/personNaming.ts).
 * One press writes through the store's setHideEmail, which paints currentUser first; a refused write puts it back.
 */
export function HideEmailGroup() {
  const on = useInboxStore((s) => (s.currentUser as any)?.hide_email === true);
  const set = useInboxStore((s) => s.setHideEmail);
  return (
    <SettingsGroup>
      <ToggleRow
        label="Hide my email from teammates"
        description="Team admins still see it on the team page."
        value={on}
        onValueChange={set}
      />
    </SettingsGroup>
  );
}
