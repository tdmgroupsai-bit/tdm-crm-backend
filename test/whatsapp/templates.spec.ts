import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplateSubmissionComponents,
  usedVariables,
  validateTemplateDraft,
} from '../../src/modules/whatsapp-integration/utils/template-draft.util';
import type { WhatsAppTemplateDraftDto } from '../../src/modules/whatsapp-integration/dto/whatsapp-templates.dto';
import { FakePrisma, makeIntegration, makeWebhookService, RoutingStubs } from './fakes';

const draft = (overrides: Partial<WhatsAppTemplateDraftDto> = {}): WhatsAppTemplateDraftDto => ({
  name: 'site_visit_invite',
  language: 'en',
  category: 'MARKETING',
  headerType: 'DOCUMENT',
  sampleProjectId: '11111111-1111-4111-8111-111111111111',
  body: 'Hi {{first_name}}, sharing the brochure of {{project_name}} with you. Shall we plan a site visit this week?',
  footer: 'Reply STOP to stop these messages',
  buttons: [{ type: 'QUICK_REPLY', text: 'Yes, call me' }],
  variables: {
    first_name: { source: 'LEAD_FIRST_NAME', text: 'Sir/Madam', sample: 'Rahul' },
    project_name: { source: 'PROJECT_NAME', text: 'our project', sample: 'Green Acres' },
    unused: { source: 'CUSTOM', text: 'x', sample: 'x' },
  },
  ...overrides,
});

describe('validateTemplateDraft', () => {
  it('accepts a good draft', () => {
    assert.deepEqual(validateTemplateDraft(draft()), []);
  });

  it('catches Meta’s usual rejection causes', () => {
    const problems = (d: Partial<WhatsAppTemplateDraftDto>) => validateTemplateDraft(draft(d)).join(' | ');
    assert.match(problems({ body: '{{first_name}}, your brochure is ready for you to read today' }), /start or end/);
    assert.match(problems({ body: 'Hello there, here is {{first_name}} {{project_name}} for you to look at' }), /next to each other/);
    assert.match(problems({ body: 'Hi {{1}}, here is your brochure for the project you asked about' }), /not a number/);
    assert.match(problems({ variables: { first_name: { source: 'LEAD_FIRST_NAME', sample: '' } } }), /example value/);
    assert.match(problems({ variables: {} }), /Say what fills \{\{first_name\}\}/);
    assert.match(problems({ sampleProjectId: undefined }), /Choose a project/);
    assert.match(problems({ headerType: 'TEXT', headerText: 'Hello {{first_name}}' }), /title can’t contain blanks/);
    assert.match(problems({ buttons: [{ type: 'URL', text: 'Site', url: 'example' }] }), /full web address/);
    assert.match(problems({ buttons: [{ type: 'PHONE_NUMBER', text: 'Call', phoneNumber: '98123' }] }), /country code/);
    assert.match(problems({ body: 'Hi {{first_name}} {{project_name}} ok' }), /Too many blanks|next to each other/);
  });
});

describe('buildTemplateSubmissionComponents', () => {
  it('builds Meta’s named-variable format with the sample brochure', () => {
    const components = buildTemplateSubmissionComponents(draft(), 'handle-123');
    assert.deepEqual(components, [
      { type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['handle-123'] } },
      {
        type: 'BODY',
        text: 'Hi {{first_name}}, sharing the brochure of {{project_name}} with you. Shall we plan a site visit this week?',
        example: {
          body_text_named_params: [
            { param_name: 'first_name', example: 'Rahul' },
            { param_name: 'project_name', example: 'Green Acres' },
          ],
        },
      },
      { type: 'FOOTER', text: 'Reply STOP to stop these messages' },
      { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Yes, call me' }] },
    ]);
  });

  it('keeps only the variables the message uses', () => {
    assert.deepEqual(Object.keys(usedVariables(draft())), ['first_name', 'project_name']);
  });

  it('omits the example when there are no blanks', () => {
    const [body] = buildTemplateSubmissionComponents(
      draft({ headerType: 'NONE', body: 'Thank you for visiting our site today.', footer: '', buttons: [] }),
      null,
    );
    assert.deepEqual(body, { type: 'BODY', text: 'Thank you for visiting our site today.' });
  });
});

describe('template webhook news', () => {
  it('hands template status and category updates to the templates service', async () => {
    const prisma = new FakePrisma();
    const integration = makeIntegration();
    prisma.integrations.push(integration);
    const routing = new RoutingStubs();
    const service = makeWebhookService(prisma, {}, routing);

    const result = await service.handleEvent(integration, {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              field: 'message_template_status_update',
              value: { event: 'APPROVED', message_template_id: 123, message_template_name: 'site_visit_invite', message_template_language: 'en' } as never,
            },
            { field: 'template_category_update', value: { message_template_id: 123, new_category: 'MARKETING' } as never },
          ],
        },
      ],
    });

    assert.deepEqual(result.failures, []);
    assert.equal(routing.templateNews.length, 2);
    assert.equal(routing.templateNews[0].event, 'APPROVED');
    assert.equal(routing.templateNews[1].field, 'template_category_update');
  });
});
