/** What a row reads as to a screen reader: its facts in the order they are drawn, a pause between, and no icon's character. */
export const spoken = (...facts: ReadonlyArray<string | number | null | undefined | false>): string => facts.filter((f) => f || f === 0).join(', ');
