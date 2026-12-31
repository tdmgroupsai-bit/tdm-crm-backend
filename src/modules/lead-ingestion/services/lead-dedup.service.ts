import { Injectable, Logger } from '@nestjs/common';
import { Lead, LeadActivityType, LeadSource, LeadStatus, NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { LeadAllocationService } from './lead-allocation.service';

// A repeat from the same channel this soon after the last one is the same
// enquiry being delivered again (e.g. a webhook retry without a
// sourceLeadId), not a new one — it's absorbed without another timeline
// note or notification.
const SAME_ENQUIRY_WINDOW_MS = 60 * 60 * 1000;

/**
 * Reduces a phone number to the form leads are matched on: digits only,
 * with an international "00" prefix, then a +91 country code or a trunk 0,
 * dropped — so "+91 98123 45678", "098123-45678" and "9812345678" all
 * become "9812345678". Returns null when there are no digits to match on.
 *
 * Must stay identical to the backfill in the lead_phone_dedup migration.
 */
export function normalizePhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '').replace(/^00/, '');
  if (/^91\d{10}$/.test(digits)) return digits.slice(2);
  if (/^0\d{10}$/.test(digits)) return digits.slice(1);
  return digits || null;
}

/** normalizePhone for a list — blanks dropped, repeats (the same number written two ways) kept once. */
export function normalizePhones(raws: readonly (string | null | undefined)[]): string[] {
  return [...new Set(raws.map(normalizePhone).filter((p): p is string => !!p))];
}

/**
 * The lead's other numbers ready to save: repeats of `phone` or of each
 * other dropped, with the normalized copies dedup matches on.
 */
export function alternatePhoneFields(phone: string, alternates: readonly string[] = []) {
  const primary = normalizePhone(phone);
  const seen = new Set(primary ? [primary] : []);
  const alternatePhones: string[] = [];
  const alternatePhonesNormalized: string[] = [];
  for (const raw of alternates) {
    const key = normalizePhone(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    alternatePhones.push(raw.trim());
    alternatePhonesNormalized.push(key);
  }
  return { alternatePhones, alternatePhonesNormalized };
}

export function formatLeadNumber(leadNumber: number): string {
  return `LD-${String(leadNumber).padStart(6, '0')}`;
}

/** "MAGIC_BRICKS" -> "Magic Bricks", for timeline/notification text. */
export function formatSourceLabel(source: LeadSource): string {
  return source
    .toLowerCase()
    .split('_')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' ');
}

export interface ReEnquiry {
  /** The channel the repeat enquiry came in on. */
  source: LeadSource;
  /** Human-readable channel for the timeline/notification, e.g. "Magic Bricks" or "manual entry by a@b.com". */
  channel: string;
  performedById?: string | null;
  /** What the repeat enquiry carried (payload, message…), kept on the timeline entry. */
  details?: Record<string, unknown>;
}

export interface ReEnquiryResult {
  lead: Lead;
  /** The existing lead was LOST and has been put back in the pipeline. */
  reopened: boolean;
  /** False when absorbed as a repeat delivery of the same enquiry (nothing logged). */
  logged: boolean;
}

/**
 * One person = one lead per organization. Every lead-creation path (portal
 * webhooks, manual entry, WhatsApp) checks here first by phone number — any
 * of the lead's numbers — and,
 * on a match, records the repeat enquiry on the existing lead instead of
 * saving a duplicate:
 *  - open (New / Assigned / In progress): timeline note + assignee notified
 *  - Lost: reopened to Assigned — same owner if still active, otherwise a
 *    freshly allocated one — plus note + notification
 *  - Converted: stays converted; note + notification only
 */
@Injectable()
export class LeadDedupService {
  private readonly logger = new Logger(LeadDedupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocationService: LeadAllocationService,
  ) {}

  /**
   * The lead any of these numbers already belongs to — as its main number
   * or one of its alternates. `excludeLeadId` skips that lead (when
   * checking an edit of its own numbers).
   */
  async findExistingByPhone(
    organizationId: string,
    phones: string | readonly string[],
    excludeLeadId?: string,
  ): Promise<Lead | null> {
    const keys = normalizePhones(typeof phones === 'string' ? [phones] : phones);
    if (keys.length === 0) return null;

    // Oldest first: if duplicates predate this check, the original lead wins.
    return this.prisma.lead.findFirst({
      where: {
        organizationId,
        ...(excludeLeadId ? { id: { not: excludeLeadId } } : {}),
        OR: [{ phoneNormalized: { in: keys } }, { alternatePhonesNormalized: { hasSome: keys } }],
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  async recordReEnquiry(existing: Lead, enquiry: ReEnquiry): Promise<ReEnquiryResult> {
    if (await this.isRepeatDelivery(existing, enquiry.source)) {
      return { lead: existing, reopened: false, logged: false };
    }

    let lead = existing;
    let reopened = false;

    if (existing.status === LeadStatus.LOST) {
      let assignedToId = existing.assignedToId;
      if (assignedToId) {
        const stillActive = await this.prisma.user.findFirst({
          where: { id: assignedToId, isActive: true, isDeleted: false },
          select: { id: true },
        });
        if (!stillActive) assignedToId = null;
      }
      // A reopened lead goes back into the rotation for its channel, like when it first came in.
      assignedToId ??= await this.allocationService.selectAssigneeForChannel(
        existing.organizationId,
        existing.intakeChannel,
        existing.projectId,
      );

      lead = await this.prisma.lead.update({
        where: { id: existing.id },
        data: {
          status: assignedToId ? LeadStatus.ASSIGNED : LeadStatus.NEW,
          assignedToId,
          assignedAt: assignedToId === existing.assignedToId ? existing.assignedAt : assignedToId ? new Date() : null,
          progressStage: null,
          progressStageNote: null,
        },
      });
      reopened = true;

      await this.prisma.leadActivityLog.create({
        data: {
          leadId: lead.id,
          type: LeadActivityType.STATUS_UPDATED,
          description: `Status changed from LOST to ${lead.status} — reopened after a new enquiry via ${enquiry.channel}`,
          performedById: enquiry.performedById ?? null,
          metadata: {
            previousStatus: LeadStatus.LOST,
            newStatus: lead.status,
            previousAssigneeId: existing.assignedToId,
            newAssigneeId: lead.assignedToId,
            reason: 're-enquiry',
          },
        },
      });
    }

    await this.prisma.leadActivityLog.create({
      data: {
        leadId: lead.id,
        type: LeadActivityType.RE_ENQUIRED,
        description: `Enquired again via ${enquiry.channel} — matched to this lead by phone number, so no duplicate was created`,
        performedById: enquiry.performedById ?? null,
        metadata: {
          source: enquiry.source,
          channel: enquiry.channel,
          reopened,
          ...(enquiry.details ? { details: enquiry.details as Prisma.InputJsonObject } : {}),
        },
      },
    });

    if (lead.assignedToId && lead.assignedToId !== enquiry.performedById) {
      await this.prisma.notification.create({
        data: {
          organizationId: lead.organizationId,
          userId: lead.assignedToId,
          type: NotificationType.GENERIC,
          title: reopened ? 'Lost lead is back' : 'Lead enquired again',
          message: `${lead.fullName} (${formatLeadNumber(lead.leadNumber)}) enquired again via ${enquiry.channel}${
            reopened ? ' — the lead has been reopened and is in your pipeline again' : ''
          }.`,
          leadId: lead.id,
        },
      });
    }

    this.logger.log(`Re-enquiry via ${enquiry.channel} matched existing lead ${lead.id}${reopened ? ' (reopened)' : ''}`);

    return { lead, reopened, logged: true };
  }

  private async isRepeatDelivery(lead: Lead, source: LeadSource): Promise<boolean> {
    const since = new Date(Date.now() - SAME_ENQUIRY_WINDOW_MS);
    if (lead.source === source && lead.createdAt >= since) return true;

    const recent = await this.prisma.leadActivityLog.findFirst({
      where: {
        leadId: lead.id,
        type: LeadActivityType.RE_ENQUIRED,
        createdAt: { gte: since },
        metadata: { path: ['source'], equals: source },
      },
      select: { id: true },
    });
    return !!recent;
  }
}
