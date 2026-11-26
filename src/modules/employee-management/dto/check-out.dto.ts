import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
  ValidationArguments,
  registerDecorator,
} from 'class-validator';
import { normaliseWorkReportCounts, WORK_REPORT_KEYS, WORK_REPORT_MAX_COUNT } from '../constants/work-report.constants';

function IsWorkReportCounts() {
  return (target: object, propertyName: string) =>
    registerDecorator({
      name: 'isWorkReportCounts',
      target: target.constructor,
      propertyName,
      validator: {
        validate: (value: unknown) => normaliseWorkReportCounts(value) !== null,
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property} must only contain whole numbers from 0 to ${WORK_REPORT_MAX_COUNT} for: ${WORK_REPORT_KEYS.join(', ')}`,
      },
    });
}

export class CheckOutDto {
  @ApiProperty({
    required: false,
    example: 'Visited the Sharma family at Sunrise Meadows; follow up on Monday',
    description: 'Optional extra notes. A check-out needs this and/or at least one count above 0.',
  })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(5000)
  summary?: string;

  @ApiProperty({
    required: false,
    description: 'How many of each thing was done today, e.g. { "outgoingCalls": 42, "siteVisitsCompleted": 2 }',
    example: { outgoingCalls: 42, incomingCalls: 11, siteVisitsCompleted: 2 },
  })
  @IsOptional()
  @IsWorkReportCounts()
  counts?: Record<string, number>;

  @ApiProperty({
    required: false,
    type: [String],
    description: "Leads the day's work was done on — must be leads the caller can see",
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  leadIds?: string[];
}
