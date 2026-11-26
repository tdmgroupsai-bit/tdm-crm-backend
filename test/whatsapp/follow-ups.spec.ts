import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toWhatsAppNumber } from '../../src/modules/whatsapp-integration/utils/whatsapp-phone.util';
import {
  buildTemplateComponents,
  describeTemplate,
  MetaTemplate,
  renderTemplateText,
  requiredParameterKeys,
  templateVariables,
} from '../../src/modules/whatsapp-integration/utils/whatsapp-template.util';
import { ContentContext, ContentLead, leadContent } from '../../src/modules/whatsapp-integration/utils/follow-up-content.util';
import { optOutKeyword } from '../../src/modules/whatsapp-integration/utils/whatsapp-payload.util';

describe('toWhatsAppNumber', () => {
  it('adds +91 to a 10-digit Indian mobile', () => {
    assert.equal(toWhatsAppNumber('9812345678'), '919812345678');
    assert.equal(toWhatsAppNumber('98123 45678'), '919812345678');
    assert.equal(toWhatsAppNumber('09812345678'), '919812345678');
  });

  it('keeps numbers that already carry a country code', () => {
    assert.equal(toWhatsAppNumber('+91 98123-45678'), '919812345678');
    assert.equal(toWhatsAppNumber('919812345678'), '919812345678');
    assert.equal(toWhatsAppNumber('+971501234567'), '971501234567');
    assert.equal(toWhatsAppNumber('00971501234567'), '971501234567');
  });

  it('refuses what can’t be a mobile number', () => {
    assert.equal(toWhatsAppNumber(''), null);
    assert.equal(toWhatsAppNumber(null), null);
    assert.equal(toWhatsAppNumber('12345'), null);
    assert.equal(toWhatsAppNumber('0112345678'), null); // 10 digits, but a landline-style start
    assert.equal(toWhatsAppNumber('5012345678901'), null); // 13 digits, no + — ambiguous
  });
});

const positional: MetaTemplate = {
  name: 'project_follow_up',
  language: 'en',
  category: 'MARKETING',
  components: [
    { type: 'HEADER', format: 'DOCUMENT' },
    { type: 'BODY', text: 'Hi {{1}}, here is the brochure of {{2}}. Shall we plan a visit, {{1}}?' },
    { type: 'FOOTER', text: 'Reply STOP to opt out' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }, { type: 'URL', text: 'Website', url: 'https://example.com' }] },
  ],
};

describe('describeTemplate', () => {
  it('reads variables, the brochure slot and buttons', () => {
    const d = describeTemplate(positional);
    assert.equal(d.supported, true);
    assert.equal(d.brochureSlot, 'DOCUMENT');
    assert.deepEqual(d.bodyVariables, ['1', '2']);
    assert.equal(d.parameterFormat, 'POSITIONAL');
    assert.deepEqual(requiredParameterKeys(d), ['body:1', 'body:2']);
  });

  it('sorts positional variables by number and keeps named ones in order', () => {
    assert.deepEqual(templateVariables('{{2}} then {{1}} then {{10}}'), ['1', '2', '10']);
    assert.deepEqual(templateVariables('Hi {{first_name}}, {{ project }} is ready, {{first_name}}'), ['first_name', 'project']);
  });

  it('reads a text header with a variable', () => {
    const d = describeTemplate({
      name: 't',
      language: 'en',
      parameter_format: 'NAMED',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Update on {{project}}' },
        { type: 'BODY', text: 'Hello {{name}}' },
      ],
    });
    assert.equal(d.brochureSlot, null);
    assert.deepEqual(requiredParameterKeys(d), ['header:project', 'body:name']);
  });

  it('flags templates the page can’t fill in', () => {
    const video = describeTemplate({ name: 'v', language: 'en', components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'x' }] });
    assert.equal(video.supported, false);
    const dynamicUrl = describeTemplate({
      name: 'u',
      language: 'en',
      components: [{ type: 'BODY', text: 'x' }, { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open', url: 'https://x.com/{{1}}' }] }],
    });
    assert.equal(dynamicUrl.supported, false);
    const otp = describeTemplate({ name: 'o', language: 'en', category: 'AUTHENTICATION', components: [{ type: 'BODY', text: 'x' }] });
    assert.equal(otp.supported, false);
  });
});

describe('building a template send', () => {
  const d = describeTemplate(positional);
  const values = { 'body:1': 'Ravi', 'body:2': 'Green Acres' };

  it('fills positional parameters in order, with the brochure in the header', () => {
    const components = buildTemplateComponents(d, values, { slot: 'DOCUMENT', mediaId: 'media-1', fileName: 'Green Acres.pdf' });
    assert.deepEqual(components, [
      { type: 'header', parameters: [{ type: 'document', document: { id: 'media-1', filename: 'Green Acres.pdf' } }] },
      { type: 'body', parameters: [{ type: 'text', text: 'Ravi' }, { type: 'text', text: 'Green Acres' }] },
    ]);
  });

  it('names parameters for NAMED templates', () => {
    const named = describeTemplate({
      name: 'n',
      language: 'en',
      parameter_format: 'NAMED',
      components: [{ type: 'BODY', text: 'Hi {{first_name}}' }],
    });
    assert.deepEqual(buildTemplateComponents(named, { 'body:first_name': 'Ravi' }, null), [
      { type: 'body', parameters: [{ type: 'text', parameter_name: 'first_name', text: 'Ravi' }] },
    ]);
  });

  it('renders the text the lead receives', () => {
    assert.equal(
      renderTemplateText(d, values),
      'Hi Ravi, here is the brochure of Green Acres. Shall we plan a visit, Ravi?\n\nReply STOP to opt out',
    );
  });
});

describe('leadContent', () => {
  const project = {
    id: 'p1',
    name: 'Green Acres',
    location: 'Sector 5',
    brochureStorageKey: 'abc.pdf',
    brochureFileName: 'Green Acres.pdf',
    brochureMimeType: 'application/pdf',
    brochureSizeBytes: 1000,
  };
  const lead = (overrides: Partial<ContentLead> = {}): ContentLead => ({
    id: 'l1',
    fullName: '  Ravi   Kumar ',
    phone: '9812345678',
    whatsappOptedOut: false,
    project,
    assignedTo: { firstName: 'Asha', lastName: 'Rao' },
    whatsappMessages: [],
    ...overrides,
  });
  const ctx = (overrides: Partial<ContentContext> = {}): ContentContext => ({
    template: describeTemplate(positional),
    parameters: { 'body:1': { source: 'LEAD_FIRST_NAME', text: 'Sir' }, 'body:2': { source: 'PROJECT_NAME' } },
    attachBrochure: true,
    fixedProject: null,
    senderName: 'Admin User',
    organizationName: 'TDM Groups',
    ...overrides,
  });

  it('builds the number and values', () => {
    const c = leadContent(ctx(), lead());
    assert.ok(!('skipReason' in c));
    assert.equal(c.to, '919812345678');
    assert.deepEqual(c.values, { 'body:1': 'Ravi', 'body:2': 'Green Acres' });
  });

  it('prefers the number the lead last wrote from', () => {
    const c = leadContent(ctx(), lead({ whatsappMessages: [{ fromPhone: '+447700900123' }] }));
    assert.ok(!('skipReason' in c) && c.to === '447700900123');
  });

  it('uses the fallback text when the lead has no value', () => {
    const c = leadContent(ctx(), lead({ fullName: '' }));
    assert.ok(!('skipReason' in c) && c.values['body:1'] === 'Sir');
  });

  it('treats stand-in names ("WhatsApp +91…", a bare number) as no name', () => {
    for (const fullName of ['WhatsApp +919811122233', '+91 98123 45678']) {
      const c = leadContent(ctx(), lead({ fullName }));
      assert.ok(!('skipReason' in c) && c.values['body:1'] === 'Sir', fullName);
    }
  });

  it('skips opted-out leads, bad numbers and missing brochures', () => {
    assert.match((leadContent(ctx(), lead({ whatsappOptedOut: true })) as { skipReason: string }).skipReason, /Opted out/);
    assert.match((leadContent(ctx(), lead({ phone: '123' })) as { skipReason: string }).skipReason, /No valid mobile/);
    assert.match((leadContent(ctx(), lead({ project: null })) as { skipReason: string }).skipReason, /No project/);
    assert.match(
      (leadContent(ctx(), lead({ project: { ...project, brochureStorageKey: null } })) as { skipReason: string }).skipReason,
      /has no brochure/,
    );
    assert.match(
      (leadContent(ctx(), lead({ project: { ...project, brochureMimeType: 'image/png' } })) as { skipReason: string }).skipReason,
      /not a PDF/,
    );
  });

  it('skips when a variable ends up empty', () => {
    const c = leadContent(ctx({ attachBrochure: false, parameters: { 'body:1': { source: 'LEAD_NAME' }, 'body:2': { source: 'PROJECT_NAME' } } }), lead({ project: null }));
    assert.match((c as { skipReason: string }).skipReason, /Nothing to fill \{\{2\}\}/);
  });

  it('uses the chosen project for everyone when one is fixed', () => {
    const other = { ...project, id: 'p2', name: 'Lake View' };
    const c = leadContent(ctx({ fixedProject: other }), lead());
    assert.ok(!('skipReason' in c) && c.values['body:2'] === 'Lake View' && c.project?.id === 'p2');
  });

  it('cleans new lines out of values', () => {
    const c = leadContent(ctx({ parameters: { 'body:1': { source: 'CUSTOM', text: 'Dear\n\n  customer' }, 'body:2': { source: 'PROJECT_NAME' } } }), lead());
    assert.ok(!('skipReason' in c) && c.values['body:1'] === 'Dear customer');
  });
});

describe('optOutKeyword', () => {
  it('recognises opt-out and opt-in replies', () => {
    assert.equal(optOutKeyword('STOP'), true);
    assert.equal(optOutKeyword(' stop. '), true);
    assert.equal(optOutKeyword('Stop promotions'), true);
    assert.equal(optOutKeyword('START'), false);
    assert.equal(optOutKeyword('please stop calling me'), null);
    assert.equal(optOutKeyword(undefined), null);
  });
});
