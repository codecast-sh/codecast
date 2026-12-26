// The one quiet line a page carries when the file holds something it does not show: the nouns of what it really has, in a fixed order.
import type { AppLocale, TranslateFn } from "@codecast/shared/i18n";
import type { Left } from "./model";

/** "Headers, comments and shapes aren't shown"; only unknown content: "Some content isn't shown". */
export function leftText(left: readonly Left[], t: TranslateFn, locale?: AppLocale): string {
  const named = left.filter((k) => k !== "other");
  if (!named.length) return t("Some content isn't shown");
  const words: Record<Exclude<Left, "other">, string> = {
    headers: t("headers"),
    footers: t("footers"),
    comments: t("comments"),
    shapes: t("shapes"),
    // Pictures are only ever left out some at a time (the first ones are kept), so the page says "some".
    images: t("some images"),
  };
  const things = named.map((k) => words[k as Exclude<Left, "other">]);
  if (left.includes("other")) things.push(t("other content"));
  let list: string;
  try {
    list = new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(things);
  } catch {
    list = things.join(", ");
  }
  return t("{things} aren't shown", { things: list.charAt(0).toUpperCase() + list.slice(1) });
}
