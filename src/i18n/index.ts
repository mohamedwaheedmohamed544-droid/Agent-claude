import { common } from "./messages/common";
import { dashboard } from "./messages/dashboard";
import { chat } from "./messages/chat";
import { agents } from "./messages/agents";
import { tasks } from "./messages/tasks";
import { approvals } from "./messages/approvals";
import { knowledge } from "./messages/knowledge";
import { files } from "./messages/files";
import { integrations } from "./messages/integrations";
import { memory } from "./messages/memory";
import { activity } from "./messages/activity";
import { analytics } from "./messages/analytics";
import { settings } from "./messages/settings";
import { office } from "./messages/office";
import { onboarding } from "./messages/onboarding";
import { schedules } from "./messages/schedules";
import { workflows } from "./messages/workflows";
import { skills } from "./messages/skills";
import { admin } from "./messages/admin";
import { adminSkills } from "./messages/admin-skills";
import { adminBilling } from "./messages/admin-billing";
import { billing } from "./messages/billing";

export type Locale = "en" | "ar";
export const LOCALES: Locale[] = ["en", "ar"];

const NAMESPACES = [common, dashboard, chat, agents, tasks, approvals, knowledge, files, integrations, memory, activity, analytics, settings, office, onboarding, schedules, workflows, skills, admin, adminSkills, adminBilling, billing];

const DICTS: Record<Locale, Record<string, string>> = {
  en: Object.assign({}, ...NAMESPACES.map((n) => n.en)),
  ar: Object.assign({}, ...NAMESPACES.map((n) => n.ar)),
};

export type TFunction = (key: string, vars?: Record<string, string | number>) => string;

/**
 * Plural forms: when `vars.n` is a number and the dictionary has `key.<category>` (CLDR categories: zero, one, two,
 * few, many, other — Arabic uses all six, English one/other), that form is used; otherwise the plain key.
 */
const PLURALS: Record<Locale, Intl.PluralRules> = { en: new Intl.PluralRules("en"), ar: new Intl.PluralRules("ar") };

export function createT(locale: Locale): TFunction {
  const dict = DICTS[locale] ?? DICTS.en;
  return (key, vars) => {
    let s: string | undefined;
    if (vars && typeof vars.n === "number") {
      const cat = (PLURALS[locale] ?? PLURALS.en).select(vars.n);
      s = dict[`${key}.${cat}`] ?? dict[`${key}.other`];
      if (s === undefined && locale !== "en" && dict[key] === undefined) s = DICTS.en[`${key}.${PLURALS.en.select(vars.n)}`];
    }
    s ??= dict[key] ?? DICTS.en[key] ?? key;
    if (vars) s = s.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : placeholder);
    return s;
  };
}

export function dirOf(locale: Locale): "rtl" | "ltr" {
  return locale === "ar" ? "rtl" : "ltr";
}

export function normalizeLocale(v: string | undefined | null): Locale {
  return v === "ar" ? "ar" : "en";
}
