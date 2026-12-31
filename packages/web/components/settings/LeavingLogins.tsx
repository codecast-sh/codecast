"use client";
// On a computer's row: a login that is signed out there and about to leave the person's machines, with the two answers
// to it. Remove now asks first (consequential); Keep it there is one press, since it only stops something.
import { useInboxStore } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useT } from "../../hooks/useI18n";
import { leavingNotices } from "../../lib/loginNotices";
import { ConsequentialSwitch } from "../consequential/ConsequentialSwitch";
import { useDevices, type Device } from "../DeviceBadge";
import { Button } from "../ui/button";

export function LeavingLogins({ d }: { d: Device }) {
  const t = useT();
  const { devices } = useDevices();
  const now = useCoarseNow(60_000);
  const answer = useInboxStore((s) => s.answerLeavingLogin);
  const notices = leavingNotices(d, devices, now, t);
  if (!notices.length) return null;
  return (
    <ul className="mt-2 space-y-2 pl-9" data-leaving-logins>
      {notices.map((n) => (
        <li key={n.login} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md bg-sol-yellow/[0.07] px-3 py-2 text-meta" data-leaving-login={n.answered ?? (n.begun ? "begun" : "open")}>
          <span className="min-w-[14rem] flex-1 text-sol-text-secondary">{n.words}</span>
          {!n.begun && (
            <span className="flex shrink-0 items-center gap-2">
              {n.answered !== "remove" && (
                <ConsequentialSwitch
                  on={false}
                  ledger={n.review}
                  onTurnOn={() => answer(d.device_id, n.login, n.since, "remove")}
                  onTurnOff={() => {}}
                  trigger={({ press }) => <Button type="button" size="xs" variant="outline" onClick={press}>{t("Remove now")}</Button>}
                />
              )}
              {n.answered !== "keep" && (
                <Button type="button" size="xs" variant="outline" onClick={() => answer(d.device_id, n.login, n.since, "keep")}>{t("Keep it there")}</Button>
              )}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
