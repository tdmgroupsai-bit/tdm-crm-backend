import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

export const TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY'] as const;
export const TEMPLATE_HEADER_TYPES = ['NONE', 'TEXT', 'DOCUMENT', 'IMAGE'] as const;
export const TEMPLATE_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER'] as const;

export class TemplateButtonDto {
  @IsIn(TEMPLATE_BUTTON_TYPES)
  type!: (typeof TEMPLATE_BUTTON_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(25)
  text!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phoneNumber?: string;
}

/** What an Admin writes on the Templates tab — checked again in validateTemplateDraft. */
export class WhatsAppTemplateDraftDto {
  /** Meta's rule: lowercase letters, digits and underscores. */
  @IsString()
  @Matches(/^[a-z0-9_]{1,512}$/, { message: 'name may only use lowercase letters, numbers and underscores' })
  name!: string;

  @IsString()
  @Matches(/^[a-z]{2,3}(_[A-Z]{2})?$/, { message: 'language must be a WhatsApp language code such as en, en_US or hi' })
  language!: string;

  @IsIn(TEMPLATE_CATEGORIES)
  category!: (typeof TEMPLATE_CATEGORIES)[number];

  @IsIn(TEMPLATE_HEADER_TYPES)
  headerType!: (typeof TEMPLATE_HEADER_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(60)
  headerText?: string;

  /** The project whose brochure Meta's reviewers see as the sample (document/picture headers). */
  @IsOptional()
  @IsUUID()
  sampleProjectId?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  body!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  footer?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => TemplateButtonDto)
  buttons?: TemplateButtonDto[];

  /** { first_name: { source: "LEAD_FIRST_NAME", text: "Sir/Madam", sample: "Rahul" } } — one per {{variable}}. */
  @IsOptional()
  @IsObject()
  variables?: Record<string, { source: string; text?: string; sample: string }>;
}
