// Which form fields hold something that must not be shown, as script a page
// runs: shared by the field reader (fieldValues.ts) and the live view's
// captions (watchActions.ts), so the two cannot disagree. The names are shared
// with what is hidden in requests and addresses (redaction.ts), where the value
// outlives its field.

/** Words, or up to three run together, that name a password, a one-time code, a PIN or a card detail. A number may follow: `password2`. */
const FIELD_WORD = /^([a-z]*(password|passwd|passcode|passphrase|pwd)[a-z]*|(user|login|account|admin|my|new|old|current|confirm|repeat|db|mail|wifi)pass|passwort|kennwort|senha|contrasena|motdepasse|otp|otpcode|totp|onetimecode|pin|pincode|cvc|cvv|csc|cvn|ssn|(credit|debit)?(card|cc)(number|num|no|nr)|((card|cc)?(expiry|expiration|exp)|exp)(date|month|year|mm|yy)?|valid(thru|through)|(card)?securitycode|(verification|authentication|sms)code)\d*$/;
/** Names a password only where the name ends on it: `user_pass`, not `passType`. */
const LAST_WORD = /^(pass|pw)\d*$/;

/** Whether `name` has such words in it. Whole words: "pass" is also passenger, passport and compass. Runs in the page too, so it uses nothing but its arguments. */
function namedBy(name: string, word: RegExp, last: RegExp): boolean {
  const words = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w, i) => word.test(w) || word.test(w + (words[i + 1] || "")) || word.test(w + (words[i + 1] || "") + (words[i + 2] || ""))) ||
    last.test(words.filter((w) => !/^\d+$/.test(w)).pop() || "");
}

/** A payment card number by its shape: 13 to 19 digits that start and check out as one. Runs in the page too. */
export function looksLikeCard(value: string): boolean {
  const d = value.trim().replace(/[ -]/g, "");
  if (!/^[2-6]\d{12,18}$/.test(d)) return false;
  const sum = [...d].reverse().reduce((n, c, i) => n + (i % 2 ? (Number(c) * 2 > 9 ? Number(c) * 2 - 9 : Number(c) * 2) : Number(c)), 0);
  return sum % 10 === 0;
}

/** Whether a field's label, placeholder or title says it holds such a thing. A label is prose, so "Forgot password?" beside an email box and "Pin this note" name nothing, and "pass" counts only alone, not in "Boarding pass". Runs in the page too. */
function labelled(text: string, named: typeof namedBy, word: RegExp, last: RegExp): boolean {
  const said = text.replace(/\b(forgot(ten)?|lost|reset|change)\s+(your\s+|my\s+)?(password|passcode|pin)\b/gi, " ").replace(/^\s*[Pp]in\s+(?!code|number)[a-z]+/, " ");
  // "MM/YY" is a card's expiry; the end of "DD/MM/YYYY" is any date's.
  if (/(?<!\bd{1,2}[\s./-]*)\bmm[\s./-]*(yy){1,2}\b/i.test(said)) return true;
  return named(said, word, /[^\s\S]/) || (!/\s/.test(said.trim()) && named(said, word, last));
}

/** A field name (a form field's, a query parameter's, a JSON key's) that says its value must not be shown. */
export const sensitiveName = (name: string): boolean => namedBy(name, FIELD_WORD, LAST_WORD);

/** Hosts (and their subdomains) whose frames exist to take payment details. */
export const PAYMENT_FRAME_HOSTS = [
  "js.stripe.com", "hooks.stripe.com", "checkout.stripe.com", "stripe.network", "checkout.link.com",
  "braintreegateway.com", "braintree-api.com", "paypal.com", "paypalobjects.com",
  "adyen.com", "squarecdn.com", "squareup.com", "checkout.com", "recurly.com", "spreedly.com",
  "chargebee.com", "authorize.net", "cybersource.com", "worldpay.com", "basistheory.com",
  "verygoodvault.com", "evervault.com", "tokenex.com", "shopifycs.com", "pci.shopifyinc.com",
  "pay.google.com", "razorpay.com", "mollie.com", "klarna.com", "paddle.com", "bluesnap.com", "globalpay.com",
];

/**
 * In-page source: `sensitive(el)`, from what the field declares or a card number it holds, and
 * `paymentFrame()`, whether this document is, or sits inside, a payment
 * provider's frame.
 */
export const SENSITIVE_FIELD_SOURCE = `
  const named = ${namedBy.toString()};
  const cardShaped = ${looksLikeCard.toString()};
  const labelled = ${labelled.toString()};
  // What a person reads as the field's name, without the options or the text of a field inside its label.
  const ownText = (n) => (n.nodeType === 3 ? n.data : /^(select|textarea|script|style)$/i.test(n.nodeName) ? "" : [...n.childNodes].map(ownText).join(" "));
  const labelsOf = (el) => {
    const root = el.getRootNode ? el.getRootNode() : null;
    const by = String(el.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean).map((id) => root && root.getElementById && root.getElementById(id));
    return [...["aria-label", "placeholder", "title"].map((n) => el.getAttribute(n)), ...[...(el.labels || []), ...by].filter(Boolean).map(ownText)].filter(Boolean).map((t) => String(t).slice(0, 300));
  };
  const sensitive = (el) => {
    const attr = (n) => String((el && el.getAttribute && el.getAttribute(n)) || "");
    if (String((el && el.type) || attr("type")).toLowerCase() === "password") return true;
    if (attr("autocomplete").toLowerCase().split(/\\s+/).some((t) => /^(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp(-month|-year)?)$/.test(t))) return true;
    if (el && typeof el.value === "string" && cardShaped(el.value)) return true;
    if (["name", "id"].some((n) => named(attr(n), ${FIELD_WORD}, ${LAST_WORD}))) return true;
    // An email or search box is never one, whatever its label mentions; nor is a box for several lines of prose.
    if (!el || !el.getAttribute || /^(email|search|url|textarea)$/i.test(String(el.type))) return false;
    return labelsOf(el).some((t) => labelled(t, named, ${FIELD_WORD}, ${LAST_WORD}));
  };
  const paymentFrame = () => {
    if (window === window.top) return false;
    const hosts = ${JSON.stringify(PAYMENT_FRAME_HOSTS)};
    return [location.origin, ...(location.ancestorOrigins || [])].some((o) => {
      let h = "";
      try { h = new URL(o).hostname; } catch {}
      return hosts.some((p) => h === p || h.endsWith("." + p));
    });
  };`;
