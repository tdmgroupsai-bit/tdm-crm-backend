import { TargetMetric, TargetPeriodType } from '@prisma/client';
import { WorkReportCounts, WorkReportKey } from './work-report.constants';

export const TARGET_METRIC_LABELS: Record<TargetMetric, string> = {
  CALLS: 'Calls',
  SITE_VISITS: 'Site visits',
  MEETINGS: 'Meetings',
  NEW_LEADS: 'New leads',
  BOOKINGS: 'Bookings / deals',
  CONVERSIONS: 'Conversions',
  SALES_AMOUNT: 'Sales amount',
};

/**
 * The check-out report counters each target type adds up, day by day. For
 * each day the higher of the report and what the CRM recorded counts (see
 * TargetsService), so the same work is never counted twice.
 */
export const TARGET_REPORT_KEYS: Record<TargetMetric, readonly WorkReportKey[]> = {
  CALLS: ['outgoingCalls'],
  SITE_VISITS: ['siteVisitsCompleted'],
  MEETINGS: ['clientMeetings', 'brokerMeetings'],
  NEW_LEADS: ['newLeads'],
  BOOKINGS: ['dealsClosed'],
  CONVERSIONS: [],
  SALES_AMOUNT: [],
};

/** Target types where "Add progress" also takes a number (calls made, rupees sold). */
export const TARGET_AMOUNT_METRICS: readonly TargetMetric[] = [TargetMetric.CALLS, TargetMetric.SALES_AMOUNT];

/** The target types a check-out report with these counts adds to. */
export function metricsFedByCounts(counts: WorkReportCounts | null): TargetMetric[] {
  if (!counts) return [];
  return (Object.keys(TARGET_REPORT_KEYS) as TargetMetric[]).filter((metric) =>
    TARGET_REPORT_KEYS[metric].some((key) => (counts[key] ?? 0) > 0),
  );
}

/** The sum of a report's counters that feed this target type. */
export function reportValueFor(metric: TargetMetric, counts: unknown): number {
  if (!counts || typeof counts !== 'object') return 0;
  const record = counts as Record<string, unknown>;
  return TARGET_REPORT_KEYS[metric].reduce((sum, key) => {
    const n = record[key];
    return sum + (typeof n === 'number' && Number.isFinite(n) ? n : 0);
  }, 0);
}

// ---------------------------------------------------------------------------
// Periods. Dates are business-timezone calendar days held as UTC-midnight
// Dates — the shape Prisma uses for @db.Date columns.
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const BUSINESS_TZ_OFFSET_MS = 330 * 60_000; // IST, UTC+5:30 (no DST)

export const MAX_TARGET_PERIOD_DAYS = 366;

/** "2026-11-26" → that day as a @db.Date value, or null if it isn't a real date. */
export function parseDateOnly(value: string | undefined | null): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

export const toDateKey = (day: Date): string => day.toISOString().slice(0, 10);

export const addDays = (day: Date, days: number): Date => new Date(day.getTime() + days * DAY_MS);

export const daysInclusive = (start: Date, end: Date): number => Math.round((end.getTime() - start.getTime()) / DAY_MS) + 1;

/**
 * The days a target covers, from the period type and a day in it: the day
 * itself, its Monday-to-Sunday week, its calendar month, or a custom range.
 */
export function resolveTargetPeriod(
  type: TargetPeriodType,
  start: Date,
  end?: Date | null,
): { startDate: Date; endDate: Date } {
  switch (type) {
    case TargetPeriodType.DAY:
      return { startDate: start, endDate: start };
    case TargetPeriodType.WEEK: {
      const monday = addDays(start, -((start.getUTCDay() + 6) % 7));
      return { startDate: monday, endDate: addDays(monday, 6) };
    }
    case TargetPeriodType.MONTH:
      return {
        startDate: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)),
        endDate: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)),
      };
    case TargetPeriodType.CUSTOM:
      return { startDate: start, endDate: end ?? start };
  }
}

/** The real instant a business day starts (00:00 IST). */
export const dayStartInstant = (day: Date): Date => new Date(day.getTime() - BUSINESS_TZ_OFFSET_MS);

/** The instant the period is over: midnight after its last day. */
export const periodEndInstant = (endDate: Date): Date => dayStartInstant(addDays(endDate, 1));

/** When the "falling behind" check runs: half-way through, or 3 PM for a one-day target. */
export function periodMidpoint(startDate: Date, endDate: Date): Date {
  const start = dayStartInstant(startDate).getTime();
  if (startDate.getTime() === endDate.getTime()) return new Date(start + 15 * 3_600_000);
  return new Date(start + (periodEndInstant(endDate).getTime() - start) / 2);
}

const dayFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
// en-GB: 'Thu, 26 Nov 2026' (en-IN adds a comma before the year).
const weekdayFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
const monthFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'long', year: 'numeric' });

/** "Thu, 26 Nov 2026" · "week of 23 Nov 2026" · "November 2026" · "1 Nov 2026 – 15 Nov 2026" */
export function formatTargetPeriod(type: TargetPeriodType, startDate: Date, endDate: Date): string {
  switch (type) {
    case TargetPeriodType.DAY:
      return weekdayFormat.format(startDate);
    case TargetPeriodType.WEEK:
      return `week of ${dayFormat.format(startDate)}`;
    case TargetPeriodType.MONTH:
      return monthFormat.format(startDate);
    case TargetPeriodType.CUSTOM:
      return startDate.getTime() === endDate.getTime()
        ? weekdayFormat.format(startDate)
        : `${dayFormat.format(startDate)} – ${dayFormat.format(endDate)}`;
  }
}

/** "40" calls, or "₹1,25,000" for a sales amount. */
export function formatTargetValue(metric: TargetMetric, value: number): string {
  return metric === TargetMetric.SALES_AMOUNT ? `₹${value.toLocaleString('en-IN')}` : String(value);
}
