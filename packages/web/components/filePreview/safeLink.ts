/** Whether a link a file carries is one a person may be sent to: a web page or a mail address. */
export function safeLink(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const t = href.trim();
  return /^(https?:\/\/|mailto:)/i.test(t) && !/[\u0000-\u001f\s]/.test(t) ? t : undefined;
}
