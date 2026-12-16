// Whether a rendered row carries a button that says a word, by its label,
// title or text. Used by the card markup tests to ask "can the person act on
// this row" without pinning where on the row the control sits.

export function rowButtons(html: string): string[] {
  return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

export function hasButton(html: string, says: RegExp): boolean {
  return rowButtons(html).some((button) => {
    const attrs = button.slice(0, button.indexOf(">") + 1);
    const label = [...attrs.matchAll(/(?:aria-label|title)="([^"]*)"/g)].map((m) => m[1]).join(" ");
    const text = button.replace(/<[^>]*>/g, " ");
    return says.test(label) || says.test(text);
  });
}
