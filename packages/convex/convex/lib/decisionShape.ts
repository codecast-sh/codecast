// Whether what a session asks is a decision a person can answer: its question, options, form, card and option pages.
import { validateChangeCard } from "@codecast/shared/contracts/changeCard";

type Ctx = { db: any };
type DecisionKind = "single" | "multi" | "rank" | "form";

// An option's page (the-line.md L6) must be a published page: a mistyped
// file path would otherwise be stored as a slug and render a dead card.
export async function missingOptionPage(ctx: Ctx, options: Array<{ page_slug?: string }>): Promise<string | null> {
  for (let i = 0; i < options.length; i++) {
    const slug = options[i]?.page_slug;
    if (!slug) continue;
    const page = await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
    if (!page) return `Option ${i + 1}: no page ${slug}`;
  }
  return null;
}

// A card is held to the same contract `cast card build` checks, so a
// decision never carries one the web cannot draw.
function invalidCard(card: unknown): string | null {
  if (card === undefined) return null;
  const checked = validateChangeCard(card);
  return checked.ok ? null : `Invalid change card: ${checked.errors.slice(0, 5).join("; ")}`;
}

export function validateShape(kind: DecisionKind, args: { question: string; options: any[]; default_option?: number; form?: any; card?: unknown }): string | null {
  if (args.question.trim().length === 0) return "Empty question";
  const cardError = invalidCard(args.card);
  if (cardError) return cardError;
  if (kind === "form") {
    if (!args.form || args.form.fields.length === 0) return "A form decision needs at least one field";
    const keys = args.form.fields.map((f: any) => f.key);
    if (new Set(keys).size !== keys.length) return "Form field keys must be unique";
  // One option is a single course: the person takes it or answers in their own words.
  } else if (args.options.length < 1) return "At least one option required";
  if (args.options.length > 9) return "At most nine options (they map to keys 1-9)";
  if (args.default_option !== undefined && (args.default_option < 0 || args.default_option >= args.options.length)) {
    return "default_option out of range";
  }
  return null;
}
