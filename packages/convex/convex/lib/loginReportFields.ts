import { v } from "convex/values";
import { LOGIN_ANSWERS } from "@codecast/shared/contracts";

/** contracts/loginReport.ts LoginReport. */
export const loginReportValidator = v.object({
  leaving: v.array(v.object({
    login: v.string(),
    since: v.number(),
    at: v.number(),
    machines: v.array(v.string()),
    unnamed: v.optional(v.number()),
    stays: v.optional(v.array(v.string())),
    removing: v.optional(v.boolean()),
  })),
  refused: v.array(v.object({ login: v.string(), machine: v.string(), on_record: v.string(), at: v.number() })),
});

/** Spread into the devices table: a computer's report on the logins it sends to its person's machines, and the person's presses on it that its daemon has not carried out yet (loginReports.ts). */
export const loginReportFields = {
  login_report: v.optional(loginReportValidator),
  login_answers: v.optional(v.array(v.object({
    login: v.string(),
    since: v.number(),
    says: v.union(...LOGIN_ANSWERS.map((a) => v.literal(a))),
    at: v.number(),
  }))),
};
