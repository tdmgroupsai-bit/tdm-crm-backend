import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * A list of "minutes before" for the reminders on the To-Do task a lead date
 * creates. Left out: a new task gets the defaults (1 day, 6 hours and 3 hours
 * before) and a moved one keeps its own. [] means only the due-time reminder.
 */
export function ReminderOffsets(what: string) {
  return applyDecorators(
    ApiProperty({
      required: false,
      type: [Number],
      example: [1440, 360, 180],
      description: `Minutes before the ${what} to remind the lead's assignee (on the To-Do task it creates).`,
    }),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(10),
    Type(() => Number),
    IsInt({ each: true }),
    Min(1, { each: true }),
    Max(60 * 24 * 30, { each: true }),
  );
}
