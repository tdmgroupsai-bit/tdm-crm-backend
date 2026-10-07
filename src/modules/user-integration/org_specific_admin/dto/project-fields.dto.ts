import { ApiProperty } from '@nestjs/swagger';
import { EmChargesStatus, LeadSource, PaymentTerms, PlotSizeMode, PropertyType } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

// Upper bounds keep a mistyped value from overflowing the DECIMAL columns
// (rate × area must fit budget_min/max's DECIMAL(14,0)).
const MAX_RATE = 1_000_000; // ₹ per sq.ft
const MAX_AREA = 10_000_000; // sq.ft
const MAX_BUDGET = 10_000_000_000_000; // ₹

export const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Trims each keyword and drops blanks and repeats ("GV Plots" / "gv plots"); anything not a list is left for validation. */
const cleanKeywords = ({ value }: { value: unknown }) => {
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) return value;
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of value as string[]) {
    const keyword = raw.trim();
    const key = keyword.toLowerCase();
    if (keyword === '' || seen.has(key)) continue;
    seen.add(key);
    cleaned.push(keyword);
  }
  return cleaned;
};

export class PlotSizeDto {
  @ApiProperty({ example: 850, description: 'Plot area in sq.ft' })
  @IsNumber()
  @IsPositive()
  @Max(MAX_AREA)
  areaSqft!: number;

  @ApiProperty({ required: false, example: 17, description: 'Width in ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  widthFt?: number | null;

  @ApiProperty({ required: false, example: 50, description: 'Length in ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  lengthFt?: number | null;
}

/**
 * Fields shared by create and update. Optional fields accept `null` to clear
 * them on update. Cross-field rules (min ≤ max, E+M status vs amount, at
 * least one plot size) are checked in ProjectsService via project-pricing.util.
 */
export class ProjectFieldsDto {
  @ApiProperty({ required: false, example: 'Near Bombay Hospital' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  landmark?: string | null;

  @ApiProperty({ enum: PropertyType, required: false, default: PropertyType.PLOT })
  @IsOptional()
  @IsEnum(PropertyType)
  propertyType?: PropertyType;

  @ApiProperty({ required: false, example: 5300, description: '₹ per sq.ft. For a single rate send the same value as max, or omit max.' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_RATE)
  basicRateMin?: number | null;

  @ApiProperty({ required: false, example: 6000, description: '₹ per sq.ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_RATE)
  basicRateMax?: number | null;

  @ApiProperty({ enum: EmChargesStatus, required: false })
  @IsOptional()
  @IsEnum(EmChargesStatus)
  emChargesStatus?: EmChargesStatus | null;

  @ApiProperty({ required: false, example: 150, description: '₹ per sq.ft, when the status is AMOUNT' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_RATE)
  emCharges?: number | null;

  @ApiProperty({ required: false, example: 'Included in basic rate', description: 'When the status is OTHERS' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  emChargesNote?: string | null;

  @ApiProperty({ required: false, example: 5 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  plcMinPercent?: number | null;

  @ApiProperty({ required: false, example: 10 })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  plcMaxPercent?: number | null;

  @ApiProperty({ required: false, default: false, description: 'PLC is not applicable' })
  @IsOptional()
  @IsBoolean()
  plcNa?: boolean;

  @ApiProperty({ required: false, example: 2800, description: 'Government guideline / collector rate, ₹ per sq.ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_RATE)
  guidelineRate?: number | null;

  @ApiProperty({ required: false, default: false })
  @IsOptional()
  @IsBoolean()
  guidelineRateApprox?: boolean;

  @ApiProperty({ required: false, default: false, description: 'Guideline rate is not applicable' })
  @IsOptional()
  @IsBoolean()
  guidelineRateNa?: boolean;

  @ApiProperty({ enum: PlotSizeMode, required: false, default: PlotSizeMode.LIST })
  @IsOptional()
  @IsEnum(PlotSizeMode)
  plotSizeMode?: PlotSizeMode;

  @ApiProperty({
    type: [PlotSizeDto],
    required: false,
    description: 'LIST mode: replaces all of the project\'s plot sizes, in order. At least one is required.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => PlotSizeDto)
  plotSizes?: PlotSizeDto[];

  @ApiProperty({ required: false, example: 1150, description: 'RANGE mode: smallest plot area in sq.ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_AREA)
  plotAreaMin?: number | null;

  @ApiProperty({ required: false, example: 2000, description: 'RANGE mode: largest plot area in sq.ft' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_AREA)
  plotAreaMax?: number | null;

  @ApiProperty({
    required: false,
    description:
      'When false the budget is calculated as basic rate × plot area and budgetMin/Max are ignored. ' +
      'Defaults to true when budgetMin/Max are sent.',
  })
  @IsOptional()
  @IsBoolean()
  budgetIsManual?: boolean;

  @ApiProperty({ required: false, example: 13500000, description: 'Whole rupees; only used when budgetIsManual' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_BUDGET)
  budgetMin?: number | null;

  @ApiProperty({ required: false, example: 14500000, description: 'Whole rupees; only used when budgetIsManual' })
  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_BUDGET)
  budgetMax?: number | null;

  @ApiProperty({ enum: PaymentTerms, required: false })
  @IsOptional()
  @IsEnum(PaymentTerms)
  paymentTerms?: PaymentTerms | null;

  @ApiProperty({ required: false, example: '25% on booking, balance in 90 days' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  remarks?: string | null;

  @ApiProperty({ required: false, example: 'Sharma Properties', description: 'Agent / broker who sent the rate list' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  sourceAgentName?: string | null;

  @ApiProperty({ required: false, example: '2026-09-20', description: 'Date of the rate list' })
  @IsOptional()
  @IsDateString()
  rateListDate?: string | null;

  @ApiProperty({ required: false, example: '3BHK residential plots near the ring road' })
  @IsOptional()
  @IsString()
  description?: string | null;

  @ApiProperty({ enum: LeadSource, isArray: true, required: false, example: ['NINETYNINE_ACRES', 'HOUSING_COM'] })
  @IsOptional()
  @IsArray()
  @IsEnum(LeadSource, { each: true })
  activePlatforms?: LeadSource[];

  @ApiProperty({
    type: [String],
    required: false,
    example: ['green valley', 'GV plots'],
    description:
      'Words that mark an enquiry as being about this project, on top of the project name — matched against a new ' +
      'WhatsApp lead\'s first message and the ad it came from, and against what a portal/ad-platform lead says. ' +
      'Replaces the whole list.',
  })
  @IsOptional()
  @Transform(cleanKeywords)
  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  whatsappKeywords?: string[];

  @ApiProperty({ required: false, default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
