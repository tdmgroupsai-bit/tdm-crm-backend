/** A message template as Meta's /{waba-id}/message_templates returns it. */
export interface MetaTemplate {
  id?: string;
  rejected_reason?: string;
  name: string;
  language: string;
  status?: string;
  category?: string;
  parameter_format?: string;
  components?: MetaTemplateComponent[];
}

interface MetaTemplateComponent {
  type?: string;
  format?: string;
  text?: string;
  buttons?: { type?: string; text?: string; url?: string }[];
}

/** Where a brochure can go in a template: its header, as a PDF or as a picture. */
export type BrochureSlot = 'DOCUMENT' | 'IMAGE';

export interface TemplateDescriptor {
  name: string;
  language: string;
  category: string | null;
  /** NAMED templates use {{first_name}}-style variables, POSITIONAL ones {{1}}, {{2}}… */
  parameterFormat: 'NAMED' | 'POSITIONAL';
  header: { format: string; text: string | null; variables: string[] } | null;
  body: string;
  bodyVariables: string[];
  footer: string | null;
  buttons: { type: string; text: string }[];
  brochureSlot: BrochureSlot | null;
  /** False when the Follow-ups page can't fill this template in (see unsupportedReason). */
  supported: boolean;
  unsupportedReason: string | null;
}

/** Buttons that need nothing filled in when the template is sent. */
const STATIC_BUTTON_TYPES = new Set(['QUICK_REPLY', 'PHONE_NUMBER', 'URL', 'VOICE_CALL']);

const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** The {{variables}} in a piece of template text, each once, in sending order. */
export function templateVariables(text: string | null | undefined): string[] {
  const seen: string[] = [];
  for (const match of (text ?? '').matchAll(VARIABLE)) {
    if (!seen.includes(match[1])) seen.push(match[1]);
  }
  // Positional variables are sent by number, whatever order the text uses them in.
  return seen.every((v) => /^\d+$/.test(v)) ? seen.sort((a, b) => Number(a) - Number(b)) : seen;
}

/** The key a variable's value is stored under: "header:1", "body:first_name"… */
export function parameterKey(part: 'header' | 'body', variable: string): string {
  return `${part}:${variable}`;
}

export function describeTemplate(t: MetaTemplate): TemplateDescriptor {
  const components = t.components ?? [];
  const header = components.find((c) => c.type === 'HEADER');
  const body = components.find((c) => c.type === 'BODY');
  const footer = components.find((c) => c.type === 'FOOTER');
  const buttons = components.find((c) => c.type === 'BUTTONS')?.buttons ?? [];

  const headerFormat = header ? (header.format ?? 'TEXT').toUpperCase() : null;
  const brochureSlot: BrochureSlot | null =
    headerFormat === 'DOCUMENT' ? 'DOCUMENT' : headerFormat === 'IMAGE' ? 'IMAGE' : null;

  let unsupportedReason: string | null = null;
  const category = t.category?.toUpperCase() ?? null;
  if (category === 'AUTHENTICATION') {
    unsupportedReason = 'Authentication (OTP) templates can’t be used for follow-ups';
  } else if (headerFormat && !['TEXT', 'DOCUMENT', 'IMAGE'].includes(headerFormat)) {
    unsupportedReason = `Templates with a ${headerFormat.toLowerCase()} header aren’t supported here`;
  } else if (components.some((c) => c.type && !['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(c.type))) {
    unsupportedReason = 'Carousel and other special templates aren’t supported here';
  } else {
    const button = buttons.find(
      (b) => !STATIC_BUTTON_TYPES.has((b.type ?? '').toUpperCase()) || (b.url ?? '').includes('{{'),
    );
    if (button) {
      unsupportedReason =
        (button.type ?? '').toUpperCase() === 'URL'
          ? 'Its link button has a variable part, which isn’t supported here'
          : `Its ${(button.type ?? 'special').toLowerCase().replace(/_/g, ' ')} button isn’t supported here`;
    }
  }

  return {
    name: t.name,
    language: t.language,
    category,
    parameterFormat: t.parameter_format?.toUpperCase() === 'NAMED' ? 'NAMED' : 'POSITIONAL',
    header: headerFormat
      ? {
          format: headerFormat,
          text: headerFormat === 'TEXT' ? header?.text ?? '' : null,
          variables: headerFormat === 'TEXT' ? templateVariables(header?.text) : [],
        }
      : null,
    body: body?.text ?? '',
    bodyVariables: templateVariables(body?.text),
    footer: footer?.text ?? null,
    buttons: buttons.map((b) => ({ type: (b.type ?? '').toUpperCase(), text: b.text ?? '' })),
    brochureSlot,
    supported: !unsupportedReason,
    unsupportedReason,
  };
}

/** Every variable the template needs filled, as parameter keys. */
export function requiredParameterKeys(d: TemplateDescriptor): string[] {
  return [
    ...(d.header?.variables ?? []).map((v) => parameterKey('header', v)),
    ...d.bodyVariables.map((v) => parameterKey('body', v)),
  ];
}

/**
 * Meta rejects parameters with new lines, tabs or runs of spaces, and empty
 * ones — this makes any value safe to send (callers make sure it isn't empty).
 */
export function cleanParameter(value: string, maxLength: number): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLength).trim();
}

/** The template's text with the values put in — what the lead actually receives. */
export function renderTemplateText(d: TemplateDescriptor, values: Record<string, string>): string {
  const fill = (text: string, part: 'header' | 'body') =>
    text.replace(VARIABLE, (whole, v: string) => values[parameterKey(part, v)] ?? whole);
  return [d.header?.text ? fill(d.header.text, 'header') : null, fill(d.body, 'body'), d.footer]
    .filter((p): p is string => !!p && !!p.trim())
    .join('\n\n');
}

export interface HeaderMedia {
  slot: BrochureSlot;
  mediaId: string;
  fileName?: string;
}

/** The `components` array of a template send. */
export function buildTemplateComponents(
  d: TemplateDescriptor,
  values: Record<string, string>,
  headerMedia: HeaderMedia | null,
): unknown[] {
  const textParam = (part: 'header' | 'body', v: string) => ({
    type: 'text',
    ...(d.parameterFormat === 'NAMED' ? { parameter_name: v } : {}),
    text: values[parameterKey(part, v)],
  });

  const components: unknown[] = [];
  if (headerMedia) {
    const media =
      headerMedia.slot === 'DOCUMENT'
        ? { type: 'document', document: { id: headerMedia.mediaId, ...(headerMedia.fileName ? { filename: headerMedia.fileName } : {}) } }
        : { type: 'image', image: { id: headerMedia.mediaId } };
    components.push({ type: 'header', parameters: [media] });
  } else if (d.header?.variables.length) {
    components.push({ type: 'header', parameters: d.header.variables.map((v) => textParam('header', v)) });
  }
  if (d.bodyVariables.length) {
    components.push({ type: 'body', parameters: d.bodyVariables.map((v) => textParam('body', v)) });
  }
  return components;
}
