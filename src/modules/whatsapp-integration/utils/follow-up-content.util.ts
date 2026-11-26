import { Prisma, WhatsAppMessageDirection } from '@prisma/client';
import { ParameterSource } from '../dto/follow-ups.dto';
import { toWhatsAppNumber } from './whatsapp-phone.util';
import {
  cleanParameter,
  requiredParameterKeys,
  TemplateDescriptor,
} from './whatsapp-template.util';

/** WhatsApp's limit for an image sent in a template header. */
export const MAX_HEADER_IMAGE_BYTES = 5 * 1024 * 1024;

export const CONTENT_PROJECT_SELECT = {
  id: true,
  name: true,
  location: true,
  brochureStorageKey: true,
  brochureFileName: true,
  brochureMimeType: true,
  brochureSizeBytes: true,
} satisfies Prisma.ProjectSelect;

export type ContentProject = Prisma.ProjectGetPayload<{ select: typeof CONTENT_PROJECT_SELECT }>;

/** What's read about each lead to build its follow-up. */
export const LEAD_CONTENT_SELECT = {
  id: true,
  fullName: true,
  phone: true,
  whatsappOptedOut: true,
  project: { select: CONTENT_PROJECT_SELECT },
  assignedTo: { select: { firstName: true, lastName: true } },
  // The exact WhatsApp number they last wrote from beats the saved phone.
  whatsappMessages: {
    where: { direction: WhatsAppMessageDirection.INBOUND },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { fromPhone: true },
  },
} satisfies Prisma.LeadSelect;

export type ContentLead = Prisma.LeadGetPayload<{ select: typeof LEAD_CONTENT_SELECT }>;

export interface ParameterSetting {
  source: ParameterSource;
  text?: string;
}

export interface ContentContext {
  template: TemplateDescriptor;
  parameters: Record<string, ParameterSetting>;
  attachBrochure: boolean;
  /** Set = this project for every lead; null = each lead's own. */
  fixedProject: ContentProject | null;
  senderName: string;
  organizationName: string;
}

export type LeadContent =
  | { skipReason: string }
  | { to: string; values: Record<string, string>; project: ContentProject | null };

const fullName = (p: { firstName: string; lastName: string } | null | undefined) =>
  p ? `${p.firstName} ${p.lastName}`.trim() : '';

/**
 * The lead's name, or '' when it's only a stand-in: a WhatsApp lead with no
 * profile name is saved as "WhatsApp +91…", and some portals send the
 * number as the name — "Hi WhatsApp" must fall back to the text instead.
 */
function realName(name: string): string {
  const trimmed = name.trim();
  if (/^whatsapp\s*\+?[\d\s-]+$/i.test(trimmed) || /^[+\d\s()-]+$/.test(trimmed)) return '';
  return trimmed;
}

const SOURCE_LABELS: Record<ParameterSource, string> = {
  LEAD_NAME: "lead's name",
  LEAD_FIRST_NAME: "lead's first name",
  PROJECT_NAME: 'project name',
  PROJECT_LOCATION: 'project location',
  ASSIGNEE_NAME: 'assigned person',
  SENDER_NAME: 'your name',
  ORGANIZATION_NAME: 'company name',
  CUSTOM: 'custom text',
};

/**
 * One lead's follow-up: the number it goes to and every variable's value —
 * or why the lead is left out. Used both for the preview and, again with
 * fresh data, at the moment of sending.
 */
export function leadContent(ctx: ContentContext, lead: ContentLead): LeadContent {
  if (lead.whatsappOptedOut) return { skipReason: 'Opted out of WhatsApp messages (replied STOP)' };

  const inbound = lead.whatsappMessages[0]?.fromPhone.replace(/\D/g, '');
  const to = inbound || toWhatsAppNumber(lead.phone);
  if (!to) return { skipReason: 'No valid mobile number' };

  const project = ctx.fixedProject ?? lead.project;

  if (ctx.attachBrochure) {
    if (!project) return { skipReason: 'No project, so no brochure to attach' };
    if (!project.brochureStorageKey) return { skipReason: `Project “${project.name}” has no brochure` };
    if (ctx.template.brochureSlot === 'DOCUMENT' && project.brochureMimeType !== 'application/pdf') {
      return { skipReason: `Brochure of “${project.name}” is not a PDF (this template needs a PDF)` };
    }
    if (ctx.template.brochureSlot === 'IMAGE') {
      if (!['image/jpeg', 'image/png'].includes(project.brochureMimeType ?? '')) {
        return { skipReason: `Brochure of “${project.name}” is not a JPG or PNG picture (this template needs a picture)` };
      }
      if ((project.brochureSizeBytes ?? 0) > MAX_HEADER_IMAGE_BYTES) {
        return { skipReason: `Brochure of “${project.name}” is over 5 MB, too big for a WhatsApp picture` };
      }
    }
  }

  const values: Record<string, string> = {};
  for (const key of requiredParameterKeys(ctx.template)) {
    const setting = ctx.parameters[key];
    const maxLength = key.startsWith('header:') ? 60 : 300;
    const fromLead = setting ? resolveSource(setting.source, ctx, lead, project) : '';
    const value = cleanParameter(fromLead, maxLength) || cleanParameter(setting?.text ?? '', maxLength);
    if (!value) {
      const variable = key.split(':')[1];
      return {
        skipReason: `Nothing to fill {{${variable}}} with (${setting ? SOURCE_LABELS[setting.source] : 'not set'} is empty)`,
      };
    }
    values[key] = value;
  }

  return { to, values, project };
}

function resolveSource(
  source: ParameterSource,
  ctx: ContentContext,
  lead: ContentLead,
  project: ContentProject | null,
): string {
  switch (source) {
    case 'LEAD_NAME':
      return realName(lead.fullName);
    case 'LEAD_FIRST_NAME':
      return realName(lead.fullName).split(/\s+/)[0] ?? '';
    case 'PROJECT_NAME':
      return project?.name ?? '';
    case 'PROJECT_LOCATION':
      return project?.location ?? '';
    case 'ASSIGNEE_NAME':
      return fullName(lead.assignedTo);
    case 'SENDER_NAME':
      return ctx.senderName;
    case 'ORGANIZATION_NAME':
      return ctx.organizationName;
    case 'CUSTOM':
      return ''; // the text itself is the fallback
  }
}
