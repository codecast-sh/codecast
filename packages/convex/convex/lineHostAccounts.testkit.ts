import { afterEach, beforeEach } from "bun:test";

/** Sets LINE_HOST_REFUSED_EMAILS for every test of the calling file and puts back what was there. */
export function withLineHostRefused(value: string): void {
  let before: string | undefined;
  beforeEach(() => {
    before = process.env.LINE_HOST_REFUSED_EMAILS;
    process.env.LINE_HOST_REFUSED_EMAILS = value;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.LINE_HOST_REFUSED_EMAILS;
    else process.env.LINE_HOST_REFUSED_EMAILS = before;
  });
}
