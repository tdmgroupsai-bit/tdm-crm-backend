import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractAdReferral } from '../../src/modules/whatsapp-integration/utils/whatsapp-payload.util';
import { matchProjectByKeyword } from '../../src/modules/lead-ingestion/utils/project-keyword.util';
import { FakePrisma, inboundTextPayload, makeIntegration, makeWebhookService, RoutingStubs } from './fakes';

const AD = {
  source_type: 'ad',
  source_id: '120210987654321',
  source_url: 'https://fb.me/abc',
  headline: 'Green Valley Plots – Starting ₹15 Lakh',
  body: 'Book your site visit today',
};

const GREEN_VALLEY = { id: 'project-gv', name: 'Green Valley', matchedBy: 'AD' };

function setup(configure: (routing: RoutingStubs) => void = () => undefined) {
  const prisma = new FakePrisma();
  const integration = makeIntegration();
  prisma.integrations.push(integration);
  const routing = new RoutingStubs();
  configure(routing);
  return { prisma, integration, routing, service: makeWebhookService(prisma, {}, routing) };
}

describe('ad referral parsing', () => {
  it('reads the ad id and copy from a Click-to-WhatsApp referral', () => {
    const referral = extractAdReferral({ id: 'wamid.1', from: '1', type: 'text', referral: AD });
    assert.deepEqual(referral, {
      adId: '120210987654321',
      sourceType: 'ad',
      headline: 'Green Valley Plots – Starting ₹15 Lakh',
      body: 'Book your site visit today',
      sourceUrl: 'https://fb.me/abc',
    });
  });

  it('is null for an ordinary message, and for a referral with no ad id', () => {
    assert.equal(extractAdReferral({ id: 'wamid.1', from: '1', type: 'text' }), null);
    assert.equal(extractAdReferral({ id: 'wamid.1', from: '1', type: 'text', referral: { headline: 'Hi' } }), null);
  });
});

describe('project keyword matching', () => {
  const projects = [
    { id: 'gv', name: 'Green Valley', whatsappKeywords: ['GV plots'] },
    { id: 'gv2', name: 'Green Valley Phase 2', whatsappKeywords: [] },
    { id: 'sky', name: 'Skyline Towers', whatsappKeywords: ['skyline', 'हरित नगर'] },
  ];
  const match = (text: string) => matchProjectByKeyword(text, projects)?.id ?? null;

  it('matches a project by its name or a keyword, ignoring case and punctuation', () => {
    assert.equal(match("Hi, I'm interested in GREEN-VALLEY!"), 'gv');
    assert.equal(match('send details of gv plots'), 'gv');
    assert.equal(match('Is Skyline ready to move?'), 'sky');
    assert.equal(match('मुझे हरित नगर के बारे में बताएं'), 'sky');
  });

  it('prefers the longest match when one project name contains another', () => {
    assert.equal(match('price for green valley phase 2?'), 'gv2');
  });

  it('only matches whole words', () => {
    assert.equal(match('the evergreen valleyside one'), null);
    assert.equal(match('hello'), null);
    assert.equal(match(''), null);
  });

  it('ignores keywords too short to mean anything, and refuses to guess between two projects', () => {
    assert.equal(matchProjectByKeyword('plot in gv', [{ id: 'a', name: 'Alpha', whatsappKeywords: ['gv'] }]), null);
    const twins = [
      { id: 'a', name: 'Alpha', whatsappKeywords: ['ring road'] },
      { id: 'b', name: 'Beta', whatsappKeywords: ['ring road'] },
    ];
    assert.equal(matchProjectByKeyword('plots near ring road', twins), null);
  });
});

describe('routing a new WhatsApp lead', () => {
  it('sends an ordinary message to the org-wide manager rotation', async () => {
    const { prisma, integration, routing, service } = setup();

    await service.handleEvent(integration, inboundTextPayload());

    const lead = prisma.leads[0];
    assert.equal(lead.source, 'WHATSAPP');
    assert.equal(lead.projectId, null);
    assert.equal(lead.adSourceId, null);
    assert.equal(lead.assignedToId, 'user-1');
    assert.equal(lead.status, 'ASSIGNED');
    assert.deepEqual(routing.allocatedProjectIds, [null]);
    assert.equal(routing.captured[0].actionNeeded, null);
  });

  it('tags an ad lead with its project and allocates it within that project', async () => {
    const { prisma, integration, routing, service } = setup((r) => {
      r.routesByProject = true;
      r.project = GREEN_VALLEY;
      r.allocation = { assigneeId: 'manager-gv', outcome: 'PROJECT_TEAM' };
    });

    await service.handleEvent(integration, inboundTextPayload({ referral: AD }));

    const lead = prisma.leads[0];
    assert.equal(lead.source, 'META_CLICK_TO_WHATSAPP');
    assert.equal(lead.sourceLeadId, '919812345678');
    assert.equal(lead.projectId, 'project-gv');
    assert.equal(lead.adSourceId, 'ad-source-120210987654321');
    assert.equal(lead.assignedToId, 'manager-gv');
    assert.deepEqual(routing.allocatedProjectIds, ['project-gv']);
    assert.equal(routing.recordedAds[0].headline, AD.headline);
    assert.equal(routing.captured[0].actionNeeded, null);
    assert.match(prisma.activityLogs[0].description, /for project Green Valley \(the ad is linked to it\)/);
  });

  it('holds a lead from an unmapped ad for the Admin when the org routes by project', async () => {
    const { prisma, integration, routing, service } = setup((r) => {
      r.routesByProject = true;
    });

    await service.handleEvent(integration, inboundTextPayload({ referral: AD }));

    const lead = prisma.leads[0];
    assert.equal(lead.assignedToId, null);
    assert.equal(lead.status, 'NEW');
    assert.equal(lead.projectId, null);
    assert.equal(lead.adSourceId, 'ad-source-120210987654321');
    assert.deepEqual(routing.allocatedProjectIds, []);
    assert.match(routing.captured[0].actionNeeded!, /isn't linked to a project yet/);
    assert.match(prisma.activityLogs[0].description, /waiting for the ad to be linked to a project/);
  });

  it('does not hold an unmapped-ad lead in an org that does not route by project', async () => {
    const { prisma, integration, routing, service } = setup();

    await service.handleEvent(integration, inboundTextPayload({ referral: AD }));

    assert.equal(prisma.leads[0].assignedToId, 'user-1');
    assert.deepEqual(routing.allocatedProjectIds, [null]);
    assert.equal(routing.captured[0].actionNeeded, null);
  });

  it('asks the Admin to build a team when the project has no managers', async () => {
    const { prisma, integration, routing, service } = setup((r) => {
      r.routesByProject = true;
      r.project = GREEN_VALLEY;
      r.allocation = { assigneeId: 'manager-any', outcome: 'NO_PROJECT_TEAM' };
    });

    await service.handleEvent(integration, inboundTextPayload({ referral: AD }));

    assert.equal(prisma.leads[0].assignedToId, 'manager-any');
    assert.match(routing.captured[0].actionNeeded!, /Project Green Valley has no managers yet, so the lead went to the general manager rotation/);
  });

  it('leaves the lead unassigned for the Admin when the whole project team is away', async () => {
    const { prisma, integration, routing, service } = setup((r) => {
      r.routesByProject = true;
      r.project = GREEN_VALLEY;
      r.allocation = { assigneeId: null, outcome: 'PROJECT_TEAM_UNAVAILABLE' };
    });

    await service.handleEvent(integration, inboundTextPayload({ referral: AD }));

    assert.equal(prisma.leads[0].assignedToId, null);
    assert.equal(prisma.leads[0].status, 'NEW');
    assert.equal(prisma.leads[0].projectId, 'project-gv');
    assert.match(routing.captured[0].actionNeeded!, /absent or on leave today/);
  });
});

describe('an ad lead who messages again', () => {
  it('keeps later messages on the lead the ad click created', async () => {
    const { prisma, integration, service } = setup();

    await service.handleEvent(integration, inboundTextPayload({ wamid: 'wamid.A', referral: AD }));
    await service.handleEvent(integration, inboundTextPayload({ wamid: 'wamid.B', text: 'What is the price?' }));

    assert.equal(prisma.leads.length, 1);
    assert.equal(prisma.messages[0].leadId, prisma.messages[1].leadId);
  });

  it('logs a tap on an ad by someone already in the CRM as a re-enquiry, without re-routing them', async () => {
    const { prisma, integration, routing, service } = setup();
    await service.handleEvent(integration, inboundTextPayload({ wamid: 'wamid.A' }));
    routing.project = GREEN_VALLEY;

    await service.handleEvent(integration, inboundTextPayload({ wamid: 'wamid.B', referral: AD }));

    assert.equal(prisma.leads.length, 1);
    assert.deepEqual(routing.allocatedProjectIds, [null]);
    assert.equal(routing.reEnquiries.length, 1);
    assert.equal(routing.reEnquiries[0].source, 'META_CLICK_TO_WHATSAPP');
    assert.match(routing.reEnquiries[0].channel, /Click-to-WhatsApp ad \("Green Valley Plots.*"\) for project Green Valley/);
  });
});
