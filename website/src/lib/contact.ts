import type { Lang } from "../i18n/ui";

/**
 * Where visitors can write. Paste the addresses here: an option without one is left out of the
 * published page (and shown as a placeholder in development).
 */

/** Feedback form that needs no account (Google Forms), one per language or the same in both. */
export const FEEDBACK_FORM: Record<Lang, string> = {
    es: "https://forms.gle/s1Mu874yhxNP5q3z8",
    en: "https://forms.gle/s1Mu874yhxNP5q3z8",
};

/** Profile on X, for example "https://x.com/name". */
export const X_PROFILE = "";

const ISSUES = "https://github.com/ArguedasG/onyx-chess-lab/issues";

/** The templates are the files in .github/ISSUE_TEMPLATE. */
export const REPORT_BUG_URL = `${ISSUES}/new?template=bug.yml`;
export const SUGGEST_URL = `${ISSUES}/new?template=improvement.yml`;
export const ISSUES_URL = ISSUES;
