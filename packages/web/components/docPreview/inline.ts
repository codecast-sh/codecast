// The one place an item goes into the paragraph being read, shared by the body and the drawings so that neither
// imports the other: through the budget of items (`Ctx.inline`), and noted as something a person sees.
import type { St } from "./body";
import type { Inline } from "./model";

export function put(st: St, item: Inline): void {
  st.ctx.inline(st.para.runs, item);
  st.visible = true;
  st.ctx.seen++;
}
