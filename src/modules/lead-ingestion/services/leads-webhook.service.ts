import { Injectable, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { LeadActivityType, LeadStatus, PlatformIntegration } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { IncomingLeadWebhookDto } from '../dto/incoming-lead-webhook.dto';
import { LeadAllocationService } from './lead-allocation.service';

@Injectable()
export class LeadsWebhookService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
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

  async ingest(
    integration: PlatformIntegration,
    payload: IncomingLeadWebhookDto,
  ) {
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
            source: integration.platform,
            sourceLeadId: payload.sourceLeadId,
          },
        },
      });

      if (existing) {
        return { status: 'duplicate' as const, leadId: existing.id };
      }
    }

    // Try to resolve projectName to an actual Project row. Falls
    // back to storing it as free text in propertyInterest when there
    // is no clean match — never blocks lead creation either way.
    let projectId: string | undefined;
    if (payload.projectName) {
      const project = await this.prisma.project.findFirst({
        where: {
          organizationId: integration.organizationId,
          name: { equals: payload.projectName, mode: 'insensitive' },
        },
      });
      projectId = project?.id;
    }

    // Auto-allocate to a presales team member the moment the lead is
    // saved: project-wise pool when the org uses PROJECT_WISE mode and the
    // project resolved above, otherwise (or as a fallback) the org-wide pool.
    const assignedToId = await this.allocationService.selectAssignee(
      integration.organizationId,
      projectId ?? null,
    );

    const lead = await this.prisma.lead.create({
      data: {
        organizationId: integration.organizationId,
        source: integration.platform,
        sourceLeadId: payload.sourceLeadId,
        fullName: payload.fullName,
        phone: payload.phone,
        email: payload.email,
        projectId,
        propertyInterest: payload.propertyInterest ?? payload.projectName,
        unitType: payload.unitType,
        budgetMin: payload.budgetMin,
        budgetMax: payload.budgetMax,
        city: payload.city,
        message: payload.message,
        receivedAt: payload.receivedAt
          ? new Date(payload.receivedAt)
          : undefined,
        // Prisma Json field
         rawPayload: { ...payload },
        status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
        assignedToId,
        assignedAt: assignedToId ? new Date() : null,
      },
    });

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.CREATED,
        description: `Lead ingested via webhook from ${integration.platform}${assignedToId ? ' and auto-assigned' : ''}`,
        metadata: { assignedToId, source: integration.platform, projectId: projectId ?? null },
      },
    });

    return { status: 'created' as const, leadId: lead.id, assignedToId };
  }
}
