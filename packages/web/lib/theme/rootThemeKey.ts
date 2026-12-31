/** Palette changes are carried by the root classes and inline theme variables. */
export function rootThemeKey(root: HTMLElement = document.documentElement): string {
  return `${root.className}|${root.getAttribute("style") ?? ""}`;
}
