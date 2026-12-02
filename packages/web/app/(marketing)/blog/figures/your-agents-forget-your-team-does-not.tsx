import { SOL } from "../blogChrome";

// Genuine material from the author's account on 2026-08-15, all of it from
// sessions in the codecast repository. The quoted message is message 26 of
// session jx7c9d2, trimmed where marked with an editorial "…"; one em dash in
// it is set as a colon. The cast context capture is CLI output, excerpted the
// same way.

const FOUND_IT = `Found it. Your SEO is bad for one dominant, fixable reason: **your own server serves Googlebot a blank page**. Everything else is secondary.

\`packages/web/server/bot-meta.ts\` is a link-unfurl middleware built so Slack and Twitter cards look nice. But \`Googlebot\`, \`bingbot\`, and \`Applebot\` are in its \`BOT_UA_PATTERNS\` list. When Google crawls any page, the middleware returns \`ogHtml()\`: a head full of meta tags and a literal empty \`<body></body>\`. …

The unfurl middleware and SEO have opposite needs that got conflated. Slack and Discord only read \`<head>\` tags, so an empty body is fine for them. Google reads the body and follows links. One \`isBot()\` list treating both audiences the same means the feature that makes share cards pretty is the same feature that blinds Google. The fix is to split the list, not delete the middleware.
`;

/** Message 26 of the session, quoted as written (its markdown left as typed). */
export function FoundIt() {
  return (
    <blockquote className="rounded-xl border px-5 py-4 text-[15px] leading-7 whitespace-pre-wrap text-left" style={{ borderColor: SOL.base2, color: SOL.base01 }}>
      {FOUND_IT.trim()}
    </blockquote>
  );
}
