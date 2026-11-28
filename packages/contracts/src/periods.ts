import { isoWeekRange, isValidDate } from "./time.ts";

export const PERIOD_REPORTS = {
  weekly: { label: "周报", collection: "weeklies", parameter: "week", format: "YYYY-Www" },
  monthly: { label: "月报", collection: "monthlies", parameter: "month", format: "YYYY-MM" },
} as const;

export type PeriodKind = keyof typeof PERIOD_REPORTS;

export function isPeriodKey(kind: PeriodKind, key: string): boolean {
  return kind === "weekly" ? isoWeekRange(key) !== null : /^\d{4}-\d{2}$/.test(key) && isValidDate(`${key}-01`);
}
