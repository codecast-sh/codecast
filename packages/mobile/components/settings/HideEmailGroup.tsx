import { useRef, useState } from 'react';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { isParkedDispatchError } from '@codecast/web/store/mutativeMiddleware';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { showNotice } from '@/lib/undoBar';
import { SettingsGroup, ToggleRow } from './SettingsUI';

/**
 * Keep this person's email from teammates (users.hide_email, off until turned on; convex lib/personNaming.ts).
 * One press writes through the store's setHideEmail, which paints currentUser first; a refused write puts it back and says so,
 * unless the app's own failure line (DispatchFailureNotice) already did.
 * The server's answer says whether the press also changed the person's name, and the group says so in one line
 * under it. A write queued offline has no answer here (the store rejects it as parked), so it shows no line.
 */
export function HideEmailGroup() {
  const on = useInboxStore((s) => (s.currentUser as any)?.hide_email === true);
  const setHideEmail = useInboxStore((s) => s.setHideEmail);
  const [named, setNamed] = useState<{ on: boolean; name: string } | null>(null);
  const presses = useRef(0);
  const set = (enabled: boolean) => {
    const press = ++presses.current;
    setNamed(null);
    setHideEmail(enabled).then(
      (answer) => {
        // Only the newest press speaks: an earlier one may answer after it.
        if (press === presses.current && answer?.name_changed && answer.name) setNamed({ on: enabled, name: answer.name });
      },
      (e: unknown) => {
        if (!isParkedDispatchError(e) && !wasDispatchFailureReported(e)) showNotice("Couldn't save. Try again");
      },
    );
  };
  const line = named
    ? named.on
      ? `Your name is now ${named.name}, because the old one came from your address`
      : `Your name is ${named.name} again`
    : undefined;
  return (
    <SettingsGroup footnote={line}>
      <ToggleRow
        label="Hide my email from teammates"
        description="Team admins still see it on the team page. Text written before stays as it was, except task comments, project updates and plan notes."
        value={on}
        onValueChange={set}
      />
    </SettingsGroup>
  );
}
