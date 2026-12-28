// In a leaf of its own, like changesProseModel.ts, so the evals can read the pin
// without loading the overview module and the web code behind it.

/**
 * The model that writes the overview. A false line is the worst this can do,
 * and on fourteen real sessions Opus wrote half as many as the Sonnet model on
 * the same prompt; the notes on older stretches stay on STRONG_MODEL.
 */
export const NARRATIVE_MODEL = "claude-opus-5-6";
