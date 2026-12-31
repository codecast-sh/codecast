/** Moves to the first of `keys` in `root`, so the person lands on the field that holds the answer back. */
export function focusFormField(root: HTMLElement | null, keys: string[]): void {
  const field = [...(root?.querySelectorAll<HTMLElement>("[data-form-field]") ?? [])].find((el) => keys.includes(el.dataset.formField!));
  field?.querySelector<HTMLElement>("select, input, button")?.focus();
}
