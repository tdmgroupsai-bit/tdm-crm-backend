import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  LeadActivityType,
  LeadIntakeChannel,
  LeadSource,
  LeadStatus,
  LeadTemperature,
  PlatformIntegration,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { IncomingLeadWebhookDto } from '../dto/incoming-lead-webhook.dto';
import { LeadAllocationService, projectTeamActionNeeded } from './lead-allocation.service';
import { formatSourceLabel, LeadDedupService, normalizePhone } from './lead-dedup.service';
import { LeadNotificationsService } from './lead-notifications.service';
import { LeadProjectMatcherService } from './lead-project-matcher.service';

// Without these there's no one to call back, so the lead can't be saved.
const REQUIRED_FIELDS: (keyof IncomingLeadWebhookDto)[] = ['fullName', 'phone'];

// LeadSource codes with the underscores squashed out, so the usual ways of
// writing a platform ("Magic Bricks", "MagicBricks", "Housing.com",
// "housing_com", "No Broker") all resolve to the same code.
const LEAD_SOURCE_BY_SQUASHED_CODE = new Map<string, LeadSource>(
  Object.values(LeadSource).map((code) => [code.replace(/_/g, ''), code]),
);
// Names that don't squash onto a code on their own.
const LEAD_SOURCE_ALIASES: Record<string, LeadSource> = {
  '99ACRES': LeadSource.NINETYNINE_ACRES,
  HOUSING: LeadSource.HOUSING_COM,
};

/**
 * Maps the payload's `leadSource` onto a LeadSource code. Missing or
 * unrecognised values fall back to the integration's own platform — the
 * lead is never rejected over it; `recognized: false` only reports it.
 */
export function resolveLeadSource(
  raw: string | undefined,
  fallback: LeadSource,
): { source: LeadSource; recognized: boolean } {
  const squashed = (raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!squashed) return { source: fallback, recognized: true };
  const source = LEAD_SOURCE_BY_SQUASHED_CODE.get(squashed) ?? LEAD_SOURCE_ALIASES[squashed];
  return source ? { source, recognized: true } : { source: fallback, recognized: false };
}

export interface ParsedIncomingLead {
  payload: IncomingLeadWebhookDto;
  /** Fields we don't use (e.g. the platform's own ids/timestamps) — kept in rawPayload. */
  ignoredFields: string[];
  /** Known fields with an unusable value (e.g. "email": "N/A") — dropped, kept in rawPayload. */
  invalidFields: string[];
}

@Injectable()
export class LeadsWebhookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
    private readonly dedupService: LeadDedupService,
    private readonly leadNotifications: LeadNotificationsService,
    private readonly projectMatcher: LeadProjectMatcherService,
  ) {}

  async findByToken(token: string): Promise<PlatformIntegration | null> {
    return this.prisma.platformIntegration.findUnique({
      where: { webhookToken: token },
    });
  }

  // Best-effort only: enforced when a header is actually sent. Many
  // RM-side setups can't add custom headers at all — a missing
  // header is treated as "unverifiable," not "invalid," so it never
  // blocks ingestion by itself.
  async verifySecretIfProvided(
    integration: PlatformIntegration,
    providedSecret?: string,
  ): Promise<void> {
    if (!providedSecret) return;

    const expected = Buffer.from(integration.webhookSecret);
    const actual = Buffer.from(providedSecret);

    const isValid =
      expected.length === actual.length && timingSafeEqual(expected, actual);

    if (!isValid) {
      throw new UnauthorizedException('Invalid webhook secret');
    }
  }

  /**
   * Lenient on purpose — every platform's system sends payloads its own way,
   * and a rejected webhook is a lost lead. Only a missing/invalid fullName
   * or phone is refused; extra fields are ignored and a bad optional value
   * is dropped, both reported back and preserved in rawPayload. Types are
   * coerced where possible (e.g. a numeric phone or "3500000" budget).
   */
  async parsePayload(body: unknown): Promise<ParsedIncomingLead> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('Request body must be a JSON object');
    }

    const payload = plainToInstance(IncomingLeadWebhookDto, body, { enableImplicitConversion: true });
    // whitelist strips every property the DTO doesn't declare.
    const errors = await validate(payload, { whitelist: true, forbidNonWhitelisted: false });

    const requiredErrors = errors.filter((e) => REQUIRED_FIELDS.includes(e.property as keyof IncomingLeadWebhookDto));
    if (requiredErrors.length > 0) {
      throw new BadRequestException(requiredErrors.flatMap((e) => Object.values(e.constraints ?? {})));
    }

    const ignoredFields = Object.keys(body).filter((key) => !(key in payload));
    const invalidFields = errors.map((e) => e.property);
    for (const field of invalidFields) {
      delete (payload as unknown as Record<string, unknown>)[field];
    }

    return { payload, ignoredFields, invalidFields };
  }

  async ingest(
    integration: PlatformIntegration,
    { payload, ignoredFields, invalidFields }: ParsedIncomingLead,
    rawBody: Record<string, unknown>,
  ) {
    // The RM sends leadSource per lead (one webhook can carry leads from
    // several platforms of the same group, e.g. Housing.com / PropTiger /
    // Makaan); when absent or unrecognised the integration's platform is used.
    const { source, recognized } = resolveLeadSource(payload.leadSource, integration.platform);
    const unusable = recognized ? invalidFields : [...invalidFields, 'leadSource'];

    // Only included in the response when there's something to report, so
    // the platform's developer can see what was skipped while testing.
    const warnings = {
      ...(ignoredFields.length > 0 ? { ignoredFields } : {}),
      ...(unusable.length > 0 ? { invalidFields: unusable } : {}),
    };

    // Update regardless of outcome below — this single field powers
    // an admin-side "hasn't received a lead in 30 days" flag later.
    await this.prisma.platformIntegration.update({
      where: { id: integration.id },
      data: { lastReceivedAt: new Date() },
    });

    // Dedup: a webhook retry from the platform's side shouldn't
    // create a second Lead for the same sourceLeadId.
    if (payload.sourceLeadId) {
      const existing = await this.prisma.lead.findUnique({
        where: {
          source_sourceLeadId: {
            source,
            sourceLeadId: payload.sourceLeadId,
          },
        },
      });

      if (existing) {
        return { status: 'duplicate' as const, leadId: existing.id, source, ...warnings };
      }
    }

    // Same person already in the CRM (matched by phone number, from any
    // channel): log the repeat enquiry on their existing lead — reopening
    // it if it was lost — rather than saving a duplicate.
    const samePerson = await this.dedupService.findExistingByPhone(integration.organizationId, payload.phone);
    if (samePerson) {
      const { lead, reopened } = await this.dedupService.recordReEnquiry(samePerson, {
        source,
        channel: formatSourceLabel(source),
        details: rawBody,
      });
      return { status: 'duplicate' as const, leadId: lead.id, matchedBy: 'phone' as const, reopened, source, ...warnings };
    }

    // Work out which project the lead is about, from the platform's project
    // name or anything else it says (see LeadProjectMatcherService). With
    // no match the project name stays as free text in propertyInterest —
    // never blocks lead creation either way.
    const project = await this.projectMatcher.matchPlatformLead(integration.organizationId, payload);
    const projectId = project?.id;

    // A lead from a portal/ad platform is a hot lead: it goes straight to a
    // Manager, who handles its follow-up themselves instead of passing it to
    // presales — one of its project's Managers when the organization routes
    // platform leads project-wise, otherwise round robin across all of them.
    const allocation = await this.allocationService.allocateToManager(
      integration.organizationId,
      projectId ?? null,
      LeadIntakeChannel.PLATFORM,
    );
    const assignedToId = allocation.assigneeId;

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: integration.organizationId,
        source,
        sourceLeadId: payload.sourceLeadId,
        fullName: payload.fullName,
        phone: payload.phone,
        phoneNormalized: normalizePhone(payload.phone),
        email: payload.email,
        projectId,
        propertyInterest: payload.propertyInterest ?? payload.projectName,
        unitType: payload.unitType,
        budgetMin: payload.budgetMin,
        budgetMax: payload.budgetMax,
        city: payload.city,
        message: payload.message,
        // Stamped by the CRM on arrival — no longer part of the format
        // shared with RMs; a platform-supplied time is still honoured.
        receivedAt: payload.receivedAt ? new Date(payload.receivedAt) : new Date(),
        // Exactly what the platform sent, extra/invalid fields included.
        rawPayload: rawBody as Prisma.InputJsonObject,
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
        intakeChannel: LeadIntakeChannel.PLATFORM,
        leadTemperature: LeadTemperature.HOT,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Hot lead ingested via webhook from ${formatSourceLabel(source)}${
          source !== integration.platform ? ` (through the ${formatSourceLabel(integration.platform)} integration)` : ''
        }${project ? ` for project ${project.name}` : ''}${assignedToId ? ' and auto-assigned to a manager' : ''}`,
        metadata: {
          assignedToId,
          source,
          integrationPlatform: integration.platform,
          projectId: projectId ?? null,
          projectMatchedBy: project?.matchedBy ?? null,
          allocation: allocation.outcome,
          intakeChannel: LeadIntakeChannel.PLATFORM,
        },
      },
    });

    await this.leadNotifications.notifyCaptured(
      lead,
      formatSourceLabel(source),
      null,
      project ? projectTeamActionNeeded(allocation, project.name) : null,
    );
    await this.leadNotifications.notifyAssigned(lead, {
      how: `a hot lead from ${formatSourceLabel(source)} — follow it up yourself`,
    });

    return { status: 'created' as const, leadId: lead.id, assignedToId, source, ...warnings };
  }
}
