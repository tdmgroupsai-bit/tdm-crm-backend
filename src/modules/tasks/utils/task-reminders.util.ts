/** No reminders configured explicitly: default to 1 day, 6 hours and 3 hours before due. */
export const DEFAULT_REMINDER_OFFSETS_MINUTES = [1440, 360, 180];
/** Offset of the reminder every task with a due time gets, at the due time itself. */
export const DUE_TIME_OFFSET = 0;

/**
 * The reminder rows for a task due at `dueAt`: one per offset before it,
 * plus one at the due time itself — so a task due sooner than its earliest
 * offset still gets reminded. Offsets left out mean the defaults; an empty
 * list means just the due-time reminder. Times already past are skipped.
 */
export function reminderRows(taskId: string, dueAt: Date, offsetsMinutes?: number[], now = new Date()) {
  const chosen = offsetsMinutes ?? DEFAULT_REMINDER_OFFSETS_MINUTES;
  const offsets = [...new Set([...chosen, DUE_TIME_OFFSET])];
  return offsets
    .map((offsetMinutes) => ({
      taskId,
      offsetMinutes,
      remindAt: new Date(dueAt.getTime() - offsetMinutes * 60_000),
    }))
    .filter((r) => r.remindAt.getTime() > now.getTime());
}

/** The "before" offsets recorded on a task's reminder rows, or undefined when it has none. */
export function offsetsFromRows(rows: { offsetMinutes: number }[]): number[] | undefined {
  if (rows.length === 0) return undefined;
  return [...new Set(rows.map((r) => r.offsetMinutes))].filter((m) => m !== DUE_TIME_OFFSET);
}
