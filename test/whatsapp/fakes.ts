import { randomUUID } from 'crypto';
import { Prisma, WhatsAppIntegration, WhatsAppIntegrationStatus } from '@prisma/client';
import { WhatsAppWebhookService } from '../../src/modules/whatsapp-integration/services/whatsapp-webhook.service';
import { MetaReferral, MetaStatus, MetaWebhookPayload } from '../../src/modules/whatsapp-integration/utils/whatsapp-payload.util';

export const APP_SECRET = '0123456789abcdef0123456789abcdef';

export function makeIntegration(overrides: Partial<WhatsAppIntegration> = {}): WhatsAppIntegration {
  return {
    id: 'int-1',
    organizationId: 'org-1',
    wabaId: 'waba-1',
    phoneNumberId: '1111111111',
    displayPhoneNumber: '+911234567890',
    businessName: 'Test Realty',
    businessManagerId: null,
    accessTokenEncrypted: 'enc:access-token',
    appSecretEncrypted: `enc:${APP_SECRET}`,
    webhookSlug: 'slug-abcdef',
    verifyToken: 'verify-token-123',
    status: WhatsAppIntegrationStatus.CONNECTED,
    verifiedAt: new Date(),
    lastError: null,
    lastInboundAt: null,
    lastOutboundAt: null,
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

type Row = Record<string, any>;

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => row[k] === v);
}

/**
 * Just enough of PrismaService, in memory, for the WhatsApp webhook paths.
 * `failNextMessageCreateWithP2002` simulates losing a race on the unique
 * waMessageId constraint.
 */
export class FakePrisma {
  integrations: WhatsAppIntegration[] = [];
  events: Row[] = [];
  messages: Row[] = [];
  leads: Row[] = [];
  activityLogs: Row[] = [];
  failNextMessageCreateWithP2002 = false;

  whatsAppIntegration = {
    findUnique: async ({ where }: { where: Row }) => this.integrations.find((i) => matches(i as Row, where)) ?? null,
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = this.integrations.find((i) => matches(i as Row, where))!;
      Object.assign(row, data);
      return row;
    },
  };

  whatsAppWebhookEvent = {
    create: async ({ data }: { data: Row }) => {
      const row = { id: randomUUID(), receivedAt: new Date(), ...data };
      this.events.push(row);
      return row;
    },
    findUnique: async ({ where }: { where: Row }) => {
      const row = this.events.find((e) => e.id === where.id);
      return row ? { ...row, integration: this.integrations.find((i) => i.id === row.integrationId) } : null;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(this.events.find((e) => e.id === where.id)!, data),
    findMany: async () => [],
  };

  whatsAppMessage = {
    findUnique: async ({ where }: { where: Row }) => this.messages.find((m) => matches(m, where)) ?? null,
    findFirst: async ({ where }: { where: Row }) => this.messages.find((m) => matches(m, where)) ?? null,
    create: async ({ data }: { data: Row }) => {
      if (this.failNextMessageCreateWithP2002) {
        this.failNextMessageCreateWithP2002 = false;
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });
      }
      const row = { id: randomUUID(), createdAt: new Date(), errorCode: null, errorMessage: null, ...data };
      this.messages.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(this.messages.find((m) => m.id === where.id)!, data),
  };

  lead = {
    findUnique: async ({ where }: { where: Row }) => {
      const key = where.source_sourceLeadId;
      return this.leads.find((l) => l.source === key.source && l.sourceLeadId === key.sourceLeadId) ?? null;
    },
    create: async ({ data }: { data: Row }) => {
      const row = { id: randomUUID(), whatsappOptedOut: false, ...data };
      this.leads.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => Object.assign(this.leads.find((l) => l.id === where.id)!, data),
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = this.leads.filter((l) => matches(l, where));
      rows.forEach((l) => Object.assign(l, data));
      return { count: rows.length };
    },
  };

  leadActivityLog = {
    create: async ({ data }: { data: Row }) => {
      this.activityLogs.push(data);
      return data;
    },
  };
}

/**
 * What the lead-routing collaborators answer, and what they were asked —
 * set the first block before a message comes in, read the second after.
 */
export class RoutingStubs {
  routesByProject = false;
  allocation: { assigneeId: string | null; outcome: string } = { assigneeId: 'user-1', outcome: 'ORG_WIDE' };
  /** The project the ad or message resolves to. */
  project: { id: string; name: string; matchedBy: string } | null = null;

  allocatedProjectIds: (string | null)[] = [];
  recordedAds: Row[] = [];
  captured: { lead: Row; channel: string; actionNeeded: string | null | undefined }[] = [];
  reEnquiries: Row[] = [];
  templateNews: Row[] = [];
}

/** A real WhatsAppWebhookService over FakePrisma, with every other collaborator stubbed. */
export function makeWebhookService(prisma: FakePrisma, env: Record<string, string> = {}, routing = new RoutingStubs()) {
  const config = { get: (key: string) => env[key] };
  const encryption = { decrypt: (value: string) => value.replace(/^enc:/, '') };
  const metaClient = {
    fetchMediaInfo: async () => ({ url: 'https://lookaside.example/media', mime_type: 'image/jpeg', file_size: 10 }),
    downloadMedia: async () => ({ body: null }),
  };
  const mediaStorage = { save: async () => ({ key: `${randomUUID()}.jpg`, size: 10 }) };
  const allocation = {
    routesByProject: async () => routing.routesByProject,
    allocateToManager: async (_organizationId: string, projectId: string | null) => {
      routing.allocatedProjectIds.push(projectId);
      return routing.allocation;
    },
  };
  const dedup = {
    findExistingByPhone: async () => null,
    recordReEnquiry: async (lead: Row, enquiry: Row) => {
      routing.reEnquiries.push(enquiry);
      return { lead };
    },
  };
  const notifications = {
    notifyCaptured: async (lead: Row, channel: string, _capturedById: unknown, actionNeeded?: string | null) => {
      routing.captured.push({ lead, channel, actionNeeded });
    },
    notifyAssigned: async () => undefined,
  };
  const adSources = {
    record: async (organizationId: string, referral: Row) => {
      const row = { id: `ad-source-${referral.adId}`, organizationId, projectId: null, ...referral };
      routing.recordedAds.push(row);
      return row;
    },
    resolveProject: async () => routing.project,
  };
  const templates = {
    applyWebhookChange: async (_integration: unknown, field: string, value: Row) => {
      routing.templateNews.push({ field, ...value });
      return `template news ${field}`;
    },
  };

  return new WhatsAppWebhookService(
    prisma as never,
    config as never,
    encryption as never,
    metaClient as never,
    mediaStorage as never,
    allocation as never,
    dedup as never,
    notifications as never,
    adSources as never,
    templates as never,
  );
}

/** A realistic Cloud API webhook body: one inbound message and/or statuses. */
export function inboundTextPayload(
  opts: { wamid?: string; from?: string; text?: string; phoneNumberId?: string; referral?: MetaReferral } = {},
): MetaWebhookPayload {
  const from = opts.from ?? '919812345678';
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '911234567890', phone_number_id: opts.phoneNumberId ?? '1111111111' },
              contacts: [{ profile: { name: 'Asha Verma' }, wa_id: from }],
              messages: [
                {
                  from,
                  id: opts.wamid ?? 'wamid.TEST1',
                  timestamp: '1759500000',
                  type: 'text',
                  text: { body: opts.text ?? 'Is the 3BHK still available?' },
                  ...(opts.referral ? { referral: opts.referral } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export function statusPayload(wamid: string, status: string, errors?: MetaStatus['errors']): MetaWebhookPayload {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '911234567890', phone_number_id: '1111111111' },
              statuses: [{ id: wamid, status, timestamp: '1759500100', recipient_id: '919812345678', ...(errors ? { errors } : {}) }],
            },
          },
        ],
      },
    ],
  };
}
