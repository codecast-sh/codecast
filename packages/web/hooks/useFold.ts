import { useContext, useState } from "react";
import { parseSearchTerms } from "@codecast/shared/search";
import { HighlightContext } from "../components/HighlightContext";

/** Whether a fold stands open: as the person left it, and open while a search matches `searchText`, the text it hides. */
export function useFold(searchText?: string, defaultOpen = false): [open: boolean, toggle: () => void] {
  const query = useContext(HighlightContext);
  const hidden = query && searchText ? searchText.toLowerCase() : "";
  const found = !!hidden && parseSearchTerms(query!).some((term) => hidden.includes(term.toLowerCase()));
  // The person's own press holds until the search changes what is found.
  const [pressed, setPressed] = useState<{ open: boolean; query: string | undefined } | null>(null);
  const open = pressed && (!found || pressed.query === query) ? pressed.open : defaultOpen || found;
  return [open, () => setPressed({ open: !open, query })];
}
