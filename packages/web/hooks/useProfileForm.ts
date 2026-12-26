import { useState } from "react";
import { changedFields } from "../lib/profileForm";
import { useInboxStore, type MyProfilePatch } from "../store/inboxStore";
import { isParkedDispatchError } from "../store/mutativeMiddleware";

const FIELDS = ["name", "bio", "title", "status", "timezone"] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;

const without = (edits: Partial<Values>, drop: (key: Field, value: string | undefined) => boolean): Partial<Values> =>
  Object.fromEntries(Object.entries(edits).filter(([key, value]) => !drop(key as Field, value))) as Partial<Values>;

/**
 * The profile form: what the person typed, laid over their user row. A field nobody edited shows the row as it is now, so
 * a name the server rewrote (hiding an address replaces one, turning it off puts it back) appears here and is never sent
 * back. Only what differs from the row is saved. The typed text stays until the server took it: a refused save rolls the
 * row back, and the form then holds the words as unsaved ones.
 */
export function useProfileForm(user: any) {
  const updateMyProfile = useInboxStore((s) => s.updateMyProfile);
  const [edits, setEdits] = useState<Partial<Values>>({});
  const row: Values = {
    name: user.name ?? "", bio: user.bio ?? "", title: user.title ?? "",
    status: user.status ?? "available", timezone: user.timezone ?? "",
  };
  const form: Values = { ...row, ...edits };
  const changed = changedFields(form, row);
  const set = (key: Field) => (value: string) =>
    setEdits((prev) => (value === row[key] ? without(prev, (k) => k === key) : { ...prev, [key]: value }));
  // Local-first: the store patches the user and roster rows now (a refusal rolls back with the standard dispatch toast). A
  // cleared field is sent as an empty string: clearing is a real edit, and updateProfile skips only undefined.
  const save = () => {
    const sent = changed;
    const settled = () => setEdits((prev) => without(prev, (key, value) => value === sent[key]));
    updateMyProfile(sent as MyProfilePatch).then(settled, (error) => {
      // A save parked while offline is still delivered, so its paint stands. A refused one keeps its words, under anything typed since.
      if (isParkedDispatchError(error)) settled();
      else setEdits((prev) => ({ ...sent, ...prev }));
    });
  };
  return { form, set, dirty: Object.keys(changed).length > 0, save };
}
