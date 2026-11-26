import { PARAMETER_SOURCES, ParameterSource } from '../dto/follow-ups.dto';
import type { WhatsAppTemplateDraftDto } from '../dto/whatsapp-templates.dto';
import { templateVariables } from './whatsapp-template.util';

export interface TemplateVariableSetting {
  source: ParameterSource;
  /** Custom text, or the fallback when the lead has no value. */
  text?: string;
  /** The example Meta's reviewers see in place of the variable. */
  sample: string;
}

const VARIABLE_NAME = /^[a-z][a-z0-9_]*$/;

/**
 * Meta's template rules that can be checked before submitting — each problem
 * in plain words. Meta still reviews the wording itself.
 */
export function validateTemplateDraft(d: WhatsAppTemplateDraftDto): string[] {
  const problems: string[] = [];
  const body = d.body.trim();
  const vars = templateVariables(body);

  if (!body) problems.push('Write the message');
  for (const v of vars) {
    if (!VARIABLE_NAME.test(v)) {
      problems.push(`{{${v}}}: blanks need a name made of lowercase letters, e.g. {{first_name}} — not a number`);
    }
  }
  if (/^\{\{/.test(body) || /\}\}[.!?]?$/.test(body)) {
    problems.push('The message can’t start or end with a blank — add some words before the first and after the last');
  }
  if (/\}\}\s*\{\{/.test(body)) problems.push('Two blanks can’t sit right next to each other — put some words between them');
  if (vars.length && body.replace(/\{\{[^}]*\}\}/g, '').trim().split(/\s+/).length < vars.length * 2) {
    problems.push('Too many blanks for such a short message — WhatsApp rejects these; add more words');
  }

  for (const v of vars.filter((x) => VARIABLE_NAME.test(x))) {
    const s = d.variables?.[v];
    if (!s) {
      problems.push(`Say what fills {{${v}}}`);
      continue;
    }
    if (!(PARAMETER_SOURCES as readonly string[]).includes(s.source)) problems.push(`{{${v}}}: unknown way of filling it`);
    if (!s.sample?.trim()) problems.push(`{{${v}}}: give an example value for WhatsApp’s reviewers`);
    if (s.source === 'CUSTOM' && !s.text?.trim()) problems.push(`{{${v}}}: type the text it should say`);
  }

  if (d.headerType === 'TEXT') {
    if (!d.headerText?.trim()) problems.push('Write the title, or choose no title');
    if (d.headerText?.includes('{{')) problems.push('The title can’t contain blanks');
  }
  if ((d.headerType === 'DOCUMENT' || d.headerType === 'IMAGE') && !d.sampleProjectId) {
    problems.push('Choose a project whose brochure WhatsApp can see as the sample');
  }
  if (d.footer?.includes('{{')) problems.push('The footer can’t contain blanks');

  const buttons = d.buttons ?? [];
  if (buttons.filter((b) => b.type === 'URL').length > 2) problems.push('At most 2 website buttons');
  if (buttons.filter((b) => b.type === 'PHONE_NUMBER').length > 1) problems.push('At most 1 call button');
  for (const b of buttons) {
    if (!b.text.trim()) problems.push('Every button needs a label');
    if (b.type === 'URL' && !/^https?:\/\/\S+\.\S+/.test(b.url ?? '')) problems.push(`Button “${b.text}”: enter a full web address (https://…)`);
    if (b.type === 'URL' && b.url?.includes('{{')) problems.push(`Button “${b.text}”: the web address can’t contain blanks`);
    if (b.type === 'PHONE_NUMBER' && !/^\+\d{8,15}$/.test((b.phoneNumber ?? '').replace(/[\s-]/g, ''))) {
      problems.push(`Button “${b.text}”: enter the phone number with country code, e.g. +919812345678`);
    }
  }
  return problems;
}

/** The variable settings actually used by the body (extra ones dropped, text trimmed). */
export function usedVariables(d: WhatsAppTemplateDraftDto): Record<string, TemplateVariableSetting> {
  const out: Record<string, TemplateVariableSetting> = {};
  for (const v of templateVariables(d.body)) {
    const s = d.variables?.[v];
    if (!s) continue;
    out[v] = {
      source: s.source as ParameterSource,
      ...(s.text?.trim() ? { text: s.text.trim() } : {}),
      sample: s.sample.trim(),
    };
  }
  return out;
}

/** The template's components in Meta's create/edit format (named variables). */
export function buildTemplateSubmissionComponents(d: WhatsAppTemplateDraftDto, sampleHandle: string | null): unknown[] {
  const components: unknown[] = [];
  if (d.headerType === 'TEXT' && d.headerText?.trim()) {
    components.push({ type: 'HEADER', format: 'TEXT', text: d.headerText.trim() });
  } else if ((d.headerType === 'DOCUMENT' || d.headerType === 'IMAGE') && sampleHandle) {
    components.push({ type: 'HEADER', format: d.headerType, example: { header_handle: [sampleHandle] } });
  }

  const body = d.body.trim();
  const vars = usedVariables(d);
  components.push({
    type: 'BODY',
    text: body,
    ...(Object.keys(vars).length
      ? {
          example: {
            body_text_named_params: templateVariables(body).map((v) => ({ param_name: v, example: vars[v]?.sample ?? v })),
          },
        }
      : {}),
  });

  if (d.footer?.trim()) components.push({ type: 'FOOTER', text: d.footer.trim() });

  const buttons = (d.buttons ?? []).map((b) =>
    b.type === 'URL'
      ? { type: 'URL', text: b.text.trim(), url: b.url!.trim() }
      : b.type === 'PHONE_NUMBER'
        ? { type: 'PHONE_NUMBER', text: b.text.trim(), phone_number: b.phoneNumber!.replace(/[\s-]/g, '') }
        : { type: 'QUICK_REPLY', text: b.text.trim() },
  );
  if (buttons.length) components.push({ type: 'BUTTONS', buttons });
  return components;
}
