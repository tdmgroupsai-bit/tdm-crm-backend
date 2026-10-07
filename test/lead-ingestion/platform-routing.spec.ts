import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LeadSource, PlatformIntegration } from '@prisma/client';
import { LeadsWebhookService } from '../../src/modules/lead-ingestion/services/leads-webhook.service';
import { LeadProjectMatcherService } from '../../src/modules/lead-ingestion/services/lead-project-matcher.service';
import { projectTeamActionNeeded } from '../../src/modules/lead-ingestion/services/lead-allocation.service';

type Row = Record<string, any>;

const PROJECTS = [
  { id: 'gv', organizationId: 'org-1', name: 'Green Valley', isActive: true, whatsappKeywords: ['GV plots'] },
  { id: 'sky', organizationId: 'org-1', name: 'Skyline Towers', isActive: true, whatsappKeywords: ['sky heights'] },
  { id: 'old', organizationId: 'org-1', name: 'Old Meadows', isActive: false, whatsappKeywords: ['meadows'] },
];

/** Just enough of PrismaService for project matching and platform lead intake. */
class FakePrisma {
  leads: Row[] = [];
  activityLogs: Row[] = [];

  project = {
    findFirst: async ({ where }: { where: Row }) => {
      const found = PROJECTS.find((p) => p.organizationId === where.organizationId && p.name.toLowerCase() === where.name.equals.toLowerCase());
      return found ? { id: found.id, name: found.name } : null;
    },
    findMany: async ({ where }: { where: Row }) => PROJECTS.filter((p) => p.organizationId === where.organizationId && p.isActive),
  };
  platformIntegration = { update: async () => undefined };
  lead = {
    findUnique: async () => null,
    create: async ({ data }: { data: Row }) => {
      const row = { id: `lead-${this.leads.length + 1}`, ...data };
      this.leads.push(row);
      return row;
    },
  };
  leadActivityLog = {
    create: async ({ data }: { data: Row }) => {
      this.activityLogs.push(data);
      return data;
    },
  };
}

const INTEGRATION = { id: 'pi-1', organizationId: 'org-1', platform: LeadSource.MAGIC_BRICKS } as PlatformIntegration;

function setup(allocation: { assigneeId: string | null; outcome: string } = { assigneeId: 'manager-1', outcome: 'ORG_WIDE' }) {
  const prisma = new FakePrisma();
  const asked: { projectId: string | null; channel: string }[] = [];
  const captured: { actionNeeded: string | null | undefined }[] = [];
  const service = new LeadsWebhookService(
    prisma as never,
    {
      allocateToManager: async (_org: string, projectId: string | null, channel: string) => {
        asked.push({ projectId, channel });
        return allocation;
      },
    } as never,
    { findExistingByPhone: async () => null } as never,
    {
      notifyCaptured: async (_lead: Row, _channel: string, _by: unknown, actionNeeded?: string | null) => {
        captured.push({ actionNeeded });
      },
      notifyAssigned: async () => undefined,
    } as never,
    new LeadProjectMatcherService(prisma as never),
  );
  const ingest = (payload: Row) =>
    service.ingest(INTEGRATION, { payload: { fullName: 'Asha', phone: '9812345678', ...payload } as never, ignoredFields: [], invalidFields: [] }, {});
  return { prisma, asked, captured, ingest };
}

describe('matching a platform lead to a project', () => {
  const matcher = new LeadProjectMatcherService(new FakePrisma() as never);
  const match = async (text: Row) => (await matcher.matchPlatformLead('org-1', text)) ?? null;

  it("takes the platform's project name when it is exactly one of ours, even an inactive one", async () => {
    assert.deepEqual(await match({ projectName: 'green valley' }), { id: 'gv', name: 'Green Valley', matchedBy: 'NAME' });
    assert.deepEqual(await match({ projectName: 'Old Meadows' }), { id: 'old', name: 'Old Meadows', matchedBy: 'NAME' });
  });

  it('finds a project keyword in the message', async () => {
    assert.deepEqual(await match({ message: 'Please share the price list for GV Plots' }), { id: 'gv', name: 'Green Valley', matchedBy: 'KEYWORD' });
  });

  it('finds a project named in the property interest or a longer project name', async () => {
    assert.equal((await match({ propertyInterest: '3BHK at Sky-Heights' }))?.id, 'sky');
    assert.equal((await match({ projectName: 'Green Valley Phase 1 (East)' }))?.id, 'gv');
  });

  it('lets the more specific field decide when two fields name different projects', async () => {
    assert.equal((await match({ propertyInterest: 'Skyline Towers', message: 'or maybe green valley' }))?.id, 'sky');
  });

  it('matches nothing for an unrelated message, and ignores keywords of inactive projects', async () => {
    assert.equal(await match({ message: 'Looking for a 2BHK near the airport' }), null);
    assert.equal(await match({ message: 'Is meadows still available?' }), null);
    assert.equal(await match({}), null);
  });
});

describe('routing a platform lead', () => {
  it('tags the lead with the project its message names and allocates it for that project as a platform lead', async () => {
    const { prisma, asked, captured, ingest } = setup({ assigneeId: 'manager-gv', outcome: 'PROJECT_TEAM' });

    const result = await ingest({ message: 'Interested in GV plots, call me' });

    assert.equal(result.status, 'created');
    assert.equal(prisma.leads[0].projectId, 'gv');
    assert.equal(prisma.leads[0].assignedToId, 'manager-gv');
    assert.equal(prisma.leads[0].status, 'ASSIGNED');
    assert.deepEqual(asked, [{ projectId: 'gv', channel: 'PLATFORM' }]);
    assert.equal(captured[0].actionNeeded, null);
    assert.match(prisma.activityLogs[0].description, /for project Green Valley and auto-assigned to a manager/);
    assert.equal(prisma.activityLogs[0].metadata.projectMatchedBy, 'KEYWORD');
  });

  it('allocates a lead that names no project without one', async () => {
    const { prisma, asked, ingest } = setup();

    await ingest({ message: 'Looking for a 2BHK' });

    assert.equal(prisma.leads[0].projectId, undefined);
    assert.deepEqual(asked, [{ projectId: null, channel: 'PLATFORM' }]);
  });

  it('tells the Admin when the project has no managers', async () => {
    const { prisma, captured, ingest } = setup({ assigneeId: 'manager-any', outcome: 'NO_PROJECT_TEAM' });

    await ingest({ projectName: 'Skyline Towers' });

    assert.equal(prisma.leads[0].assignedToId, 'manager-any');
    assert.match(captured[0].actionNeeded!, /Project Skyline Towers has no managers yet, so the lead went to the general manager rotation/);
  });

  it("leaves the lead unassigned and tells the Admin when the project's managers are all away", async () => {
    const { prisma, captured, ingest } = setup({ assigneeId: null, outcome: 'PROJECT_TEAM_UNAVAILABLE' });

    await ingest({ projectName: 'Skyline Towers' });

    assert.equal(prisma.leads[0].assignedToId, null);
    assert.equal(prisma.leads[0].status, 'NEW');
    assert.match(captured[0].actionNeeded!, /absent or on leave today/);
  });
});

describe('project team notices', () => {
  it('only speaks up when the project team could not take the lead', () => {
    assert.equal(projectTeamActionNeeded({ assigneeId: 'm', outcome: 'PROJECT_TEAM' }, 'X'), null);
    assert.equal(projectTeamActionNeeded({ assigneeId: 'm', outcome: 'ORG_WIDE' }, 'X'), null);
    assert.equal(projectTeamActionNeeded({ assigneeId: null, outcome: 'AUTOPILOT_OFF' }, 'X'), null);
    assert.match(projectTeamActionNeeded({ assigneeId: null, outcome: 'NO_PROJECT_TEAM' }, 'X')!, /^Project X has no managers yet\. Add managers/);
  });
});
