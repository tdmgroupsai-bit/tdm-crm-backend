import { applyDecorators } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsOptional, IsString } from 'class-validator';

/** The extra projects a lead is also interested in, beside its main project. */
export function OtherProjectIds() {
  return applyDecorators(
    ApiProperty({
      required: false,
      type: [String],
      description:
        'Projects the lead is also interested in, beside projectId. Replaces the whole list; [] clears it. ' +
        "Those projects' Managers and presales can view the lead.",
    }),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(50),
    IsString({ each: true }),
  );
}
