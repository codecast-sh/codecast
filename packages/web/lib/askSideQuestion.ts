// The web's way of asking a side question: lib/sideAnswers sends it and hands
// a refusal back as text, and here it also shows as a toast. Kept apart from
// lib/sideAnswers because the phone's bundle reaches that file and has no
// DOM toast library.
import { toast } from "sonner";
import { sendSideQuestion } from "./sideAnswers";

/** Resolves with the refusal's text (already toasted), or null once the question is on its way. */
export async function askSideQuestion(conversationId: string, question: string): Promise<string | null> {
  const refusal = await sendSideQuestion(conversationId, question);
  if (refusal) toast.error(refusal);
  return refusal;
}
