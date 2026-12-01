import { BookingStatus, LeadPurpose, LeadSource, LeadTemperature, VisitStatus } from '@prisma/client';
import type { CellValue } from 'exceljs';
import { resolveLeadSource } from '../services/leads-webhook.service';

/**
 * Column layout of the Admin "upload leads from Excel" sheet, and the
 * lenient parsing of its cells. The headers are the Lead Sheet's own column
 * names, so a Lead Sheet export can be uploaded as it is — the columns the
 * CRM fills in itself (Lead ID, Assigned Executive, Lead Stage) are skipped.
 */

// Imported leads with no "Lead Source" came from the organization's own records.
export const DEFAULT_IMPORT_SOURCE = LeadSource.EXISTING_DATABASE;

export const MAX_IMPORT_ROWS = 5000;
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;

// The header row may sit below a title or a blank line or two.
export const HEADER_SEARCH_ROWS = 10;

// Wall-clock times typed into a sheet are Indian time (see business-date.util).
const IST_OFFSET_MS = 330 * 60 * 1000;

export type ImportField =
  | 'fullName'
  | 'phone'
  | 'email'
  | 'leadDate'
  | 'source'
  | 'city'
  | 'project'
  | 'propertyInterest'
  | 'unitType'
  | 'budget'
  | 'budgetMin'
  | 'budgetMax'
  | 'plotSizeSqFt'
  | 'purpose'
  | 'leadTemperature'
  | 'lastContactedAt'
  | 'nextFollowUpAt'
  | 'siteVisitDate'
  | 'visitStatus'
  | 'mainObjection'
  | 'bookingProbability'
  | 'bookingStatus'
  | 'bookingValue'
  | 'lostNurtureReason'
  | 'remarks';

export interface ImportColumn {
  field: ImportField;
  /** The header in the downloadable template — the Lead Sheet's wording. */
  header: string;
  /** Other headers accepted for this column (matched ignoring case, spaces and punctuation). */
  aliases?: string[];
  required?: boolean;
  /** What goes in the column, for the template's instructions sheet. */
  hint: string;
  example: string | number;
}

export const IMPORT_COLUMNS: ImportColumn[] = [
  {
    field: 'fullName',
    header: 'Customer Name',
    aliases: ['Name', 'Full Name', 'Customer', 'Lead Name', 'Client Name'],
    required: true,
    hint: 'Required.',
    example: 'Ravi Kumar',
  },
  {
    field: 'phone',
    header: 'Mobile No.',
    aliases: ['Mobile', 'Mobile Number', 'Phone', 'Phone Number', 'Phone No', 'Contact', 'Contact Number', 'Contact No', 'WhatsApp Number'],
    required: true,
    hint:
      'Required. 7–15 digits, with or without +91. For more than one number, separate them with commas — the first is the main number, the rest are saved as alternate numbers of the same lead. Keep this column formatted as Text, or Excel turns comma-separated numbers into one long number.',
    example: '+919876543210, 9123456789',
  },
  { field: 'email', header: 'Email', aliases: ['Email ID', 'Email Address', 'E-mail', 'Mail'], hint: 'Optional.', example: 'ravi.kumar@example.com' },
  {
    field: 'leadDate',
    header: 'Lead Date',
    aliases: ['Date', 'Enquiry Date', 'Received Date', 'Received', 'Created Date'],
    hint: 'When the enquiry came in, e.g. 27/09/2026. Defaults to the upload time.',
    example: '27/09/2026',
  },
  {
    field: 'source',
    header: 'Lead Source',
    aliases: ['Source', 'Platform', 'Channel'],
    hint: 'e.g. 99acres, MagicBricks, Housing.com, Facebook, Walk In, Referral. Defaults to Existing Database.',
    example: '99acres',
  },
  {
    field: 'city',
    header: 'Interested Location',
    aliases: ['Location', 'City', 'Area', 'Preferred Location', 'Locality'],
    hint: 'Optional.',
    example: 'Andheri West, Mumbai',
  },
  {
    field: 'project',
    header: 'Project',
    aliases: ['Project Name', 'Interested Project'],
    hint: 'Matched to your projects by name; otherwise kept as the lead’s property interest.',
    example: 'Sunrise Meadows Phase 2',
  },
  {
    field: 'propertyInterest',
    header: 'Property Interest',
    aliases: ['Interest', 'Requirement', 'Property Type', 'Property Requirement'],
    hint: 'Optional, free text.',
    example: 'Residential plot',
  },
  { field: 'unitType', header: 'Unit Type', aliases: ['BHK', 'Configuration', 'Unit'], hint: 'Optional, e.g. 3BHK.', example: '3BHK' },
  {
    field: 'budget',
    header: 'Budget (₹)',
    aliases: ['Budget', 'Budget Range', 'Budget INR', 'Budget Rs'],
    hint: 'A number or a range — 5000000, 35-50 L, 1.2 Cr.',
    example: '35 L - 50 L',
  },
  { field: 'budgetMin', header: 'Budget Min (₹)', aliases: ['Budget Min', 'Min Budget', 'Minimum Budget'], hint: 'Optional, instead of Budget.', example: '' },
  { field: 'budgetMax', header: 'Budget Max (₹)', aliases: ['Budget Max', 'Max Budget', 'Maximum Budget'], hint: 'Optional, instead of Budget.', example: '' },
  {
    field: 'plotSizeSqFt',
    header: 'Plot Size (Sq Ft)',
    aliases: ['Plot Size', 'Plot Size Sqft', 'Plot Area', 'Area Sqft', 'Size'],
    hint: 'Sq.ft, or width x length such as 30x40.',
    example: 1200,
  },
  { field: 'purpose', header: 'Purpose', hint: 'Self Use, Investment, Rental or Other.', example: 'Investment' },
  {
    field: 'leadTemperature',
    header: 'Lead Temperature',
    aliases: ['Temperature', 'Lead Type'],
    hint: 'Hot, Warm or Cold.',
    example: 'Warm',
  },
  {
    field: 'lastContactedAt',
    header: 'Last Contact Date',
    aliases: ['Last Contacted', 'Last Contact', 'Last Called'],
    hint: 'Optional date (and time).',
    example: '',
  },
  {
    field: 'nextFollowUpAt',
    header: 'Next Follow-up Date',
    aliases: ['Next Follow up', 'Next Followup', 'Follow up Date', 'Followup Date', 'Follow-up'],
    hint: 'Optional date (and time), e.g. 30/09/2026 11:00.',
    example: '30/09/2026 11:00',
  },
  { field: 'siteVisitDate', header: 'Site Visit Date', aliases: ['Visit Date'], hint: 'Optional date.', example: '' },
  {
    field: 'visitStatus',
    header: 'Visit Status',
    hint: 'Not Scheduled, Scheduled, Done, Cancelled or Rescheduled.',
    example: 'Not Scheduled',
  },
  { field: 'mainObjection', header: 'Main Objection', aliases: ['Objection'], hint: 'Optional.', example: '' },
  {
    field: 'bookingProbability',
    header: 'Booking Probability %',
    aliases: ['Booking Probability', 'Probability', 'Probability %'],
    hint: '0–100.',
    example: '',
  },
  { field: 'bookingStatus', header: 'Booking Status', hint: 'Not Booked, Booked or Cancelled.', example: '' },
  { field: 'bookingValue', header: 'Booking Value (₹)', aliases: ['Booking Value', 'Booking Amount'], hint: 'Optional amount.', example: '' },
  {
    field: 'lostNurtureReason',
    header: 'Lost/Nurture Reason',
    aliases: ['Lost Reason', 'Nurture Reason'],
    hint: 'Optional.',
    example: '',
  },
  {
    field: 'remarks',
    header: 'Remarks',
    aliases: ['Notes', 'Note', 'Comments', 'Comment', 'Message'],
    hint: 'Optional.',
    example: 'Interested in corner plots',
  },
];

/** "Mobile No." / "mobile_no" / "MOBILE NO" -> "mobileno" — how headers and enum values are compared. */
function squash(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const FIELD_BY_HEADER = new Map<string, ImportField>();
for (const column of IMPORT_COLUMNS) {
  for (const name of [column.header, ...(column.aliases ?? [])]) {
    FIELD_BY_HEADER.set(squash(name), column.field);
  }
}

export interface HeaderMapping {
  /** Sheet column number -> the lead field it fills. */
  fields: Map<number, ImportField>;
  /** Sheet column number -> header text, for every non-empty header cell. */
  headers: Map<number, string>;
  /** Headers that don't fill a field (unknown, or a repeat of an earlier column). */
  ignored: string[];
}

/**
 * Maps one row of cell texts (by column number) onto lead fields. Returns
 * null unless it has both required columns — i.e. it isn't the header row.
 */
export function mapHeaderRow(cells: Map<number, string>): HeaderMapping | null {
  const fields = new Map<number, ImportField>();
  const headers = new Map<number, string>();
  const ignored: string[] = [];
  const taken = new Set<ImportField>();

  for (const [col, text] of cells) {
    if (!text) continue;
    headers.set(col, text);
    const field = FIELD_BY_HEADER.get(squash(text));
    if (field && !taken.has(field)) {
      fields.set(col, field);
      taken.add(field);
    } else {
      ignored.push(text);
    }
  }

  const required = IMPORT_COLUMNS.filter((c) => c.required).map((c) => c.field);
  return required.every((f) => taken.has(f)) ? { fields, headers, ignored } : null;
}

// --- Cell values -----------------------------------------------------------

/** A cell reduced to what a person typed or sees: text, number, boolean, date or nothing. */
export type CellInput = string | number | boolean | Date | null;

export function cellInput(value: CellValue): CellInput {
  if (value == null) return null;
  if (value instanceof Date || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.trim() || null;
  if ('richText' in value) return value.richText.map((r) => r.text).join('').trim() || null;
  if ('hyperlink' in value) return cellInput(value.text as CellValue);
  if ('formula' in value || 'sharedFormula' in value) return cellInput((value.result ?? null) as CellValue);
  return null; // error values such as #N/A
}

export function cellText(value: CellInput): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

/** JSON-safe copy of a row for Lead.rawPayload. */
export function toRawValue(value: CellInput): string | number | boolean | null {
  return value instanceof Date ? value.toISOString() : value;
}

// --- Field parsers -----------------------------------------------------------
// Each returns undefined for a value it can't use; the caller records that
// as a warning and imports the lead without it.

const PHONE_PATTERN = /^\+?[0-9]{7,15}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parsePhone(value: CellInput): string | undefined {
  // Excel stores long numbers as floats, e.g. 919876543210.
  const text = typeof value === 'number' ? String(Math.round(value)) : cellText(value);
  const compact = text.replace(/[\s\-().]/g, '');
  return PHONE_PATTERN.test(compact) ? compact : undefined;
}

// Commas are the documented separator; ; / | and line breaks are accepted too.
const PHONE_LIST_SEPARATOR = /[,;/|\n]+/;
// A number cell longer than this can't be one phone number: it's usually
// "98765 43210,91234 56789" that Excel read as a single number (commas as
// thousands separators), with digits already lost to rounding.
const MAX_PHONE_NUMBER_CELL = 999_999_999_999_999;

export interface ParsedPhones {
  /** Valid numbers in the order written, repeats dropped — the first is the main number. */
  phones: string[];
  /** Parts that aren't a valid number, as written. */
  invalid: string[];
  /** The cell is a number too long to be a phone number (see MAX_PHONE_NUMBER_CELL). */
  mangled: boolean;
}

/** A "Mobile No." cell holding one number or several, comma-separated. */
export function parsePhones(value: CellInput): ParsedPhones {
  if (typeof value === 'number' && Math.abs(value) > MAX_PHONE_NUMBER_CELL) {
    return { phones: [], invalid: [], mangled: true };
  }
  const parts = typeof value === 'number' ? [value] : cellText(value).split(PHONE_LIST_SEPARATOR);
  const phones: string[] = [];
  const invalid: string[] = [];
  for (const part of parts) {
    const text = cellText(part);
    if (!text) continue;
    const phone = parsePhone(part);
    if (!phone) invalid.push(text);
    else if (!phones.includes(phone)) phones.push(phone);
  }
  return { phones, invalid, mangled: false };
}

export function parseEmail(value: CellInput): string | undefined {
  const text = cellText(value).toLowerCase();
  return EMAIL_PATTERN.test(text) ? text : undefined;
}

/** Wall-clock Indian time -> the real instant. */
function istInstant(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): Date | undefined {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second) - IST_OFFSET_MS);
  // Rejects 31/02 and friends, which Date.UTC would silently roll over.
  const check = new Date(date.getTime() + IST_OFFSET_MS);
  return check.getUTCDate() === day && check.getUTCMonth() === month - 1 ? date : undefined;
}

const DAY_FIRST_DATE = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2}|\d{4})(?:[ T,]+(\d{1,2})[:.](\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i;
const ISO_LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * Dates as they show up in sheets: real date cells, Excel serial numbers,
 * day-first text (27/09/2026, 27-09-26 4:30 pm), or ISO text. Anything
 * without a timezone is read as Indian time.
 */
export function parseDate(value: CellInput): Date | undefined {
  if (value instanceof Date) {
    // exceljs reads a date cell's wall-clock value as if it were UTC.
    return Number.isNaN(value.getTime()) ? undefined : new Date(value.getTime() - IST_OFFSET_MS);
  }
  if (typeof value === 'number') {
    // Excel serial day numbers (1 = 1900-01-01); 20000–80000 covers 1954–2119.
    if (value < 20000 || value > 80000) return undefined;
    return new Date(Math.round((value - 25569) * 86400000) - IST_OFFSET_MS);
  }

  const text = cellText(value);
  if (!text) return undefined;

  const dayFirst = DAY_FIRST_DATE.exec(text);
  if (dayFirst) {
    const [, d, m, y, h, min, s, ampm] = dayFirst;
    let hour = h ? Number(h) : 0;
    if (ampm) {
      if (hour < 1 || hour > 12) return undefined;
      hour = (hour % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
    }
    const year = y.length === 2 ? 2000 + Number(y) : Number(y);
    return istInstant(year, Number(m), Number(d), hour, min ? Number(min) : 0, s ? Number(s) : 0);
  }

  const isoLocal = ISO_LOCAL_DATE.exec(text);
  if (isoLocal) {
    const [, y, m, d, h, min, s] = isoLocal;
    return istInstant(Number(y), Number(m), Number(d), h ? Number(h) : 0, min ? Number(min) : 0, s ? Number(s) : 0);
  }

  // ISO with an explicit offset, e.g. a Lead Sheet export's 2026-09-27T09:15:00.000Z.
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return undefined;
}

const AMOUNT_UNITS: Record<string, number> = {
  k: 1e3,
  thousand: 1e3,
  l: 1e5,
  lac: 1e5,
  lacs: 1e5,
  lakh: 1e5,
  lakhs: 1e5,
  cr: 1e7,
  crore: 1e7,
  crores: 1e7,
};
const AMOUNT_PATTERN = /^(\d+(?:\.\d+)?)([a-z]*)$/;

function parseAmountPart(text: string): { amount: number; hasUnit: boolean } | undefined {
  const match = AMOUNT_PATTERN.exec(text);
  if (!match) return undefined;
  const [, number, unit] = match;
  if (unit && !(unit in AMOUNT_UNITS)) return undefined;
  return { amount: Number(number) * (unit ? AMOUNT_UNITS[unit] : 1), hasUnit: !!unit };
}

function normalizeAmountText(value: CellInput): string {
  return cellText(value)
    .toLowerCase()
    .replace(/₹|\brs\.?|\binr\b|,|\s/g, '');
}

/** Rupee amounts: 5000000, "50,00,000", "₹ 50 L", "1.2 Cr". */
export function parseAmount(value: CellInput): number | undefined {
  if (typeof value === 'number') return value >= 0 ? value : undefined;
  const part = parseAmountPart(normalizeAmountText(value));
  return part ? Math.round(part.amount) : undefined;
}

/** A budget: one amount (min = max) or a range such as "35-50 L" or "40 L to 1 Cr". */
export function parseBudget(value: CellInput): { min: number; max: number } | undefined {
  if (typeof value === 'number') return value >= 0 ? { min: value, max: value } : undefined;

  const parts = normalizeAmountText(value).split(/-|–|—|to/).filter(Boolean);
  if (parts.length === 1) {
    const amount = parseAmount(parts[0]);
    return amount === undefined ? undefined : { min: amount, max: amount };
  }
  if (parts.length !== 2) return undefined;

  // "35-50 L": the unit written once applies to both ends.
  const unitOf = (text: string) => AMOUNT_PATTERN.exec(text)?.[2] ?? '';
  const [lowText, highText] = parts;
  const low = parseAmountPart(unitOf(lowText) ? lowText : lowText + unitOf(highText));
  const high = parseAmountPart(highText);
  if (!low || !high) return undefined;
  const [min, max] = [Math.round(low.amount), Math.round(high.amount)].sort((a, b) => a - b);
  return { min, max };
}

/** Sq.ft: 1200, "1200 sqft", or a plot's width x length ("30x40", "30 * 40"). */
export function parsePlotSize(value: CellInput): number | undefined {
  if (typeof value === 'number') return value > 0 ? value : undefined;
  const text = cellText(value).toLowerCase().replace(/,/g, '');
  const dims = /^(\d+(?:\.\d+)?)\s*(?:ft)?\s*[x*×]\s*(\d+(?:\.\d+)?)\s*(?:ft)?$/.exec(text);
  if (dims) return Number(dims[1]) * Number(dims[2]);
  const area = /^(\d+(?:\.\d+)?)\s*(?:sq\.?\s*ft\.?|sqft|sft|sq\s*feet|square\s*feet)?$/.exec(text);
  return area && Number(area[1]) > 0 ? Number(area[1]) : undefined;
}

/** 0–100, from 60, "60%", or a percentage-formatted cell (0.6). */
export function parseProbability(value: CellInput): number | undefined {
  let n = typeof value === 'number' ? value : Number(cellText(value).replace('%', '').trim());
  if (!Number.isFinite(n)) return undefined;
  if (typeof value === 'number' && n > 0 && n < 1) n *= 100;
  n = Math.round(n);
  return n >= 0 && n <= 100 ? n : undefined;
}

function enumParser<T extends string>(values: readonly T[], aliases: Record<string, T> = {}) {
  const lookup = new Map<string, T>(values.map((v) => [squash(v), v]));
  for (const [alias, v] of Object.entries(aliases)) lookup.set(squash(alias), v);
  return (value: CellInput): T | undefined => lookup.get(squash(cellText(value)));
}

export const parsePurpose = enumParser(Object.values(LeadPurpose), {
  self: LeadPurpose.SELF_USE,
  'end use': LeadPurpose.SELF_USE,
  'end user': LeadPurpose.SELF_USE,
  investor: LeadPurpose.INVESTMENT,
  rent: LeadPurpose.RENTAL,
});
export const parseTemperature = enumParser(Object.values(LeadTemperature));
export const parseVisitStatus = enumParser(Object.values(VisitStatus), {
  visited: VisitStatus.DONE,
  completed: VisitStatus.DONE,
  canceled: VisitStatus.CANCELLED,
});
export const parseBookingStatus = enumParser(Object.values(BookingStatus), { canceled: BookingStatus.CANCELLED });

/** Same spellings the platform webhooks accept (see resolveLeadSource). */
export function parseSource(value: CellInput): LeadSource | undefined {
  const text = cellText(value);
  if (!text) return undefined;
  const { source, recognized } = resolveLeadSource(text, DEFAULT_IMPORT_SOURCE);
  return recognized ? source : undefined;
}
