// Only new dailies use the new cutoff; saved issues retain their original windows.
export const DAILY_SCHEDULE = { effectiveDate: "2026-10-15", previousHour: 9, hour: 8 };
export const PERIOD_SCHEDULE = { weeklyEffectiveKey: "2026-W42", monthlyEffectiveKey: "2026-10", hour: 8 };

export function dailyReportHour(date: string): number {
  return date >= DAILY_SCHEDULE.effectiveDate ? DAILY_SCHEDULE.hour : DAILY_SCHEDULE.previousHour;
}

export function periodReportHour(kind: "weekly" | "monthly", key: string): number {
  const first = kind === "weekly" ? PERIOD_SCHEDULE.weeklyEffectiveKey : PERIOD_SCHEDULE.monthlyEffectiveKey;
  return key >= first ? PERIOD_SCHEDULE.hour : kind === "weekly" ? 10 : 10.5;
}
