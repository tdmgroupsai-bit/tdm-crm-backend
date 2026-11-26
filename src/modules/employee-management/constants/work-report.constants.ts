/**
 * The end-of-day work report: instead of writing a paragraph, an employee
 * taps +/- on each of these counters when checking out. The keys are what is
 * stored in Attendance.checkOutCounts, so never rename one — add a new key.
 * (The web app keeps the same list, in the same order, for the form.)
 */
export const WORK_REPORT_GROUPS = [
  {
    title: 'Calls',
    items: [
      { key: 'outgoingCalls', label: 'Total outgoing calls' },
      { key: 'incomingCalls', label: 'Total calls attended (incoming)' },
      { key: 'notPickingCalls', label: 'NPC (not picking calls)' },
      { key: 'notInterested', label: 'Not interested clients' },
      { key: 'interested', label: 'Interested / potential clients' },
    ],
  },
  {
    title: 'Site visits',
    items: [
      { key: 'siteVisitsScheduled', label: 'Total site visits scheduled' },
      { key: 'siteVisitsCompleted', label: 'Total site visits completed' },
      { key: 'siteVisitsPending', label: 'Pending / rescheduled site visits' },
    ],
  },
  {
    title: 'Meetings and connections',
    items: [
      { key: 'officeMeetings', label: 'Total office meetings attended' },
      { key: 'clientMeetings', label: 'Total client meetings' },
      { key: 'realtorConnections', label: 'Total realtor connections' },
      { key: 'brokerMeetings', label: 'Total broker / channel partner meetings' },
    ],
  },
  {
    title: 'Other',
    items: [
      { key: 'otherActivities', label: 'Other business activities' },
      { key: 'newLeads', label: 'New leads generated' },
      { key: 'dealsClosed', label: 'Deals / bookings closed' },
    ],
  },
] as const;

export type WorkReportKey = (typeof WORK_REPORT_GROUPS)[number]['items'][number]['key'];

export const WORK_REPORT_KEYS: readonly WorkReportKey[] = WORK_REPORT_GROUPS.flatMap((g) =>
  g.items.map((i) => i.key),
);

export type WorkReportCounts = Record<WorkReportKey, number>;

/** A single counter can't sensibly go beyond this (stops a typo like 99999). */
export const WORK_REPORT_MAX_COUNT = 9999;

/**
 * Cleans what the client sent into a full set of counters (missing = 0).
 * Returns null when it isn't a plain object of whole numbers from 0 up,
 * under known keys only.
 */
export function normaliseWorkReportCounts(input: unknown): WorkReportCounts | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const known = new Set<string>(WORK_REPORT_KEYS);
  const out = Object.fromEntries(WORK_REPORT_KEYS.map((k) => [k, 0])) as WorkReportCounts;
  for (const [key, value] of Object.entries(input)) {
    if (!known.has(key)) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > WORK_REPORT_MAX_COUNT) return null;
    out[key as WorkReportKey] = value;
  }
  return out;
}

export function totalOfWorkReportCounts(counts: Partial<Record<string, number>> | null | undefined): number {
  return Object.values(counts ?? {}).reduce<number>((sum, n) => sum + (typeof n === 'number' ? n : 0), 0);
}
