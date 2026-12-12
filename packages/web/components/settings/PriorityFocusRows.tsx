"use client";
// Settings › Notifications › Sessions: "Only my top priorities"
// (shared/contracts/priorityFocus), one row per workspace the person works in
// (each team, then Personal): All, the default, or a top N, under which only
// sessions on their top N priorities there buzz them.
import { SettingsOptionGroup, SettingsRow } from "./ui";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { PRIORITY_FOCUS_TOPS, focusTopFor, type PriorityFocus } from "@codecast/shared/contracts/priorityFocus";

const OPTIONS = [{ value: "all", label: "All" }, ...PRIORITY_FOCUS_TOPS.map((n) => ({ value: String(n), label: String(n) }))];

export function PriorityFocusRows() {
  const s = useTrackedStore([(st) => st.currentUser?.priority_focus, (st) => st.teams, (st) => st.currentUser?._id]);
  const setTop = useInboxStore((st) => st.setPriorityFocus);
  const focus = s.currentUser?.priority_focus as PriorityFocus | undefined;
  if (!s.currentUser?._id) return null;
  const workspaces = [
    ...[...(s.teams ?? [])]
      .filter((t: any) => t?._id && t.name)
      .sort((a: any, b: any) => a.name.localeCompare(b.name))
      .map((t: any) => ({ key: `team:${t._id}`, name: t.name as string })),
    { key: `user:${s.currentUser._id}`, name: "Personal" },
  ];
  return (
    <>
      {workspaces.map((w) => {
        const top = focusTopFor(focus, w.key);
        return (
          <SettingsRow
            key={w.key}
            label={workspaces.length > 1 ? `Top priorities in ${w.name}` : "Top priorities"}
            description="Only sessions on your top priorities buzz you. The rest land in the bell"
          >
            <SettingsOptionGroup
              label={`Top priorities in ${w.name}`}
              variant="pill"
              value={top == null ? "all" : String(top)}
              onChange={(v) => setTop(w.key, v === "all" ? null : Number(v))}
              options={OPTIONS}
            />
          </SettingsRow>
        );
      })}
    </>
  );
}
