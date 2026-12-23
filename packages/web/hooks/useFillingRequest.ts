import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { useState } from "react";

// A fill optimistically marks the row ready. Keep its editor mounted until
// the server answers so a refusal reaches the same draft on web and mobile.
export function useFillingRequest(row: SecretMeta | undefined) {
  const id = row?._id;
  const [pending, setPending] = useState<string>();
  const onFilling = (saving: boolean) => {
    setPending(current => saving ? id : current === id ? undefined : current);
  };
  const filling = !!id && pending === id;
  const showEditor = !row?.locked && (row?.status === "requested" || (filling && row?.status === "ready"));
  return { filling, showEditor, onFilling };
}
