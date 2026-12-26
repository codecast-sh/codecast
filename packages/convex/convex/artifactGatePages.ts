// What a page's address shows when it is closed to this visitor for who they are, or because its time ran out. The
// password and email walls, which a visitor can pass where they stand, are in artifactPages.ts.
import { escAttr, escHtml } from "./htmlEscape";
import { PAGE_GATE_SIGNAL } from "@codecast/shared/render";
import { GATE_ICON, LOCK_SVG, iconSvg, logoSvg, pageShell } from "./artifactPageShell";

const CLOCK_SVG = iconSvg(22, `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/>`, GATE_ICON);

/** A member-gated page (a regulated team's, or a decision card's) seen without
 * its member token. Whoever it admits opens it through the app: /pages/auth
 * signs them in, asks ownerUnlock for the token, and comes back here with it.
 * Never names the page, whose title may itself be what is closed. */
export function memberGatePage(o: { slug: string; teamName: string | null; card: boolean; shareUrl: string }): string {
  let origin = "https://codecast.sh";
  try { origin = new URL(o.shareUrl).origin; } catch { /* default host */ }
  const open = `${origin}/pages/auth?slug=${encodeURIComponent(o.slug)}&back=${encodeURIComponent(o.shareUrl)}`;
  const team = o.teamName ? escHtml(o.teamName) : "this team";
  const heading = o.card ? "Part of a decision" : `${team} members only`;
  const who = o.card ? "For team members. Sign in with an account in the team to open it." : `Sign in with an account in ${team} to open it.`;
  const body = `
${PAGE_GATE_SIGNAL}
<div class="top"><a class="brand" href="https://codecast.sh" target="_blank" rel="noopener noreferrer">${logoSvg(22)}</a></div>
<div class="card" style="max-width:420px;margin:12vh auto 0">
  <div class="glyph">${LOCK_SVG}</div>
  <h1 style="font-size:16px;color:var(--ink);margin:0 0 6px">${heading}</h1>
  <p style="margin:0 0 18px;opacity:.7">${who}</p>
  <a class="primary" id="go" href="${escAttr(open)}" style="display:block;text-align:center;text-decoration:none">Open in Codecast</a>
</div>
<script>(function(){var a=document.getElementById("go");try{var u=new URL(a.href);u.searchParams.set("back",location.href);a.href=u.toString();}catch(e){}})();</script>`;
  return pageShell(o.card ? "Part of a decision" : "Members only", body);
}

/** An expired page is shut to everyone, so nobody has shown they may read it: a page that was closed or had a password (`title` null) goes unnamed. */
export function expiredPage(o: { title: string | null }): string {
  const body = `
${PAGE_GATE_SIGNAL}
<div class="top"><a class="brand" href="https://codecast.sh" target="_blank" rel="noopener noreferrer">${logoSvg(22)}</a></div>
<div class="card" style="max-width:420px;margin:16vh auto 0;text-align:center">
  <div class="glyph" style="margin:0 auto 14px">${CLOCK_SVG}</div>
  <h1 style="font-size:16px;color:var(--ink);margin:0 0 6px">This link has expired</h1>
  <p style="margin:0;opacity:.7">The author set an expiry on ${o.title === null ? "this page" : `<b>${escHtml(o.title)}</b>`} and it has passed.</p>
  <p style="margin:14px 0 0;opacity:.55">If you need access, ask the author to republish or extend the expiry.</p>
</div>`;
  return pageShell(o.title ?? "Protected page", body);
}
