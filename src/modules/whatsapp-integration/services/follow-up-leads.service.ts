import { BadRequestException, Injectable } from '@nestjs/common';
import {
  BookingStatus,
  Prisma,
  VisitStatus,
  WhatsAppBroadcastRecipientStatus,
  WhatsAppMessageDirection,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { leadVisibilityWhere } from '../../../common/utils/lead-scope.util';
import { businessDayEndInstant, businessDayStartInstant } from '../../../common/utils/business-date.util';
import {
  FollowUpLeadFiltersDto,
  FollowUpSelectionDto,
  FollowUpSortField,
  MAX_BROADCAST_RECIPIENTS,
  NO_PROJECT,
  SearchFollowUpLeadsDto,
  UNASSIGNED,
} from '../dto/follow-ups.dto';
import { toWhatsAppNumber } from '../utils/whatsapp-phone.util';

const DAY_MS = 24 * 60 * 60 * 1000;

const NULLABLE_SORT_FIELDS: FollowUpSortField[] = ['nextFollowUpAt', 'lastContactedAt', 'budgetMax', 'leadTemperature'];

const LIST_SELECT = {
  id: true,
  leadNumber: true,
  fullName: true,
  phone: true,
  status: true,
  progressStage: true,
  leadTemperature: true,
  source: true,
  city: true,
  unitType: true,
  budgetMin: true,
  budgetMax: true,
  visitStatus: true,
  nextFollowUpAt: true,
  lastContactedAt: true,
  createdAt: true,
  whatsappOptedOut: true,
  project: { select: { id: true, name: true, brochureStorageKey: true, brochureMimeType: true } },
  assignedTo: { select: { id: true, firstName: true, lastName: true } },
  broadcastRecipients: {
    where: { status: WhatsAppBroadcastRecipientStatus.SENT },
    orderBy: { sentAt: 'desc' },
    take: 1,
    select: { sentAt: true },
  },
  whatsappMessages: {
    where: { direction: WhatsAppMessageDirection.INBOUND },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { fromPhone: true, waTimestamp: true },
  },
} satisfies Prisma.LeadSelect;

/** The Follow-ups page's lead list: the caller's leads, filtered and sorted on the server. */
@Injectable()
export class FollowUpLeadsService {
  constructor(private readonly prisma: PrismaService) {}

  async search(actor: AuthenticatedUser, dto: SearchFollowUpLeadsDto) {
    const where = this.where(actor, dto.filters ?? {});
    const page = dto.page ?? 1;
    const pageSize = dto.pageSize ?? 50;
    const sortBy = dto.sortBy ?? 'nextFollowUpAt';
    const sortDir = dto.sortDir ?? 'asc';

    const primary: Prisma.LeadOrderByWithRelationInput = NULLABLE_SORT_FIELDS.includes(sortBy)
      ? { [sortBy]: { sort: sortDir, nulls: 'last' } }
      : { [sortBy]: sortDir };

    const [total, leads] = await Promise.all([
      this.prisma.lead.count({ where }),
      this.prisma.lead.findMany({
        where,
        orderBy: [primary, { createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: LIST_SELECT,
      }),
    ]);

    const now = Date.now();
    const items = leads.map(({ broadcastRecipients, whatsappMessages, project, budgetMin, budgetMax, ...lead }) => {
      const inbound = whatsappMessages[0];
      return {
        ...lead,
        budgetMin: budgetMin?.toNumber() ?? null,
        budgetMax: budgetMax?.toNumber() ?? null,
        project: project
          ? { id: project.id, name: project.name, hasBrochure: !!project.brochureStorageKey, brochureMimeType: project.brochureMimeType }
          : null,
        whatsappNumber: inbound?.fromPhone.replace(/\D/g, '') || toWhatsAppNumber(lead.phone),
        // They wrote in within the last 24 hours, so free-form messages are allowed too.
        chatWindowOpen: !!inbound?.waTimestamp && now - inbound.waTimestamp.getTime() < DAY_MS,
        lastFollowUpSentAt: broadcastRecipients[0]?.sentAt ?? null,
      };
    });

    return { items, total, page, pageSize };
  }

  /** Ids of the leads a follow-up goes to — always within what the caller can see. */
  async resolveSelection(actor: AuthenticatedUser, selection: FollowUpSelectionDto): Promise<string[]> {
    let where: Prisma.LeadWhereInput;
    if (selection.leadIds?.length) {
      // Picked one by one: opted-out leads stay in, to be reported as skipped.
      where = {
        AND: [{ organizationId: actor.organizationId }, leadVisibilityWhere(actor), { id: { in: selection.leadIds } }],
      };
    } else if (selection.filters) {
      where = this.where(actor, selection.filters);
    } else {
      throw new BadRequestException('Choose the leads to send the follow-up to');
    }
    if (selection.excludeLeadIds?.length) {
      where = { AND: [where, { id: { notIn: selection.excludeLeadIds } }] };
    }

    const count = await this.prisma.lead.count({ where });
    if (count === 0) throw new BadRequestException('None of the chosen leads are yours to message');
    if (count > MAX_BROADCAST_RECIPIENTS) {
      throw new BadRequestException(
        `${count.toLocaleString('en-IN')} leads match — one follow-up can go to at most ${MAX_BROADCAST_RECIPIENTS.toLocaleString('en-IN')}. Narrow the filters.`,
      );
    }
    const rows = await this.prisma.lead.findMany({ where, select: { id: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => r.id);
  }

  where(actor: AuthenticatedUser, f: FollowUpLeadFiltersDto): Prisma.LeadWhereInput {
    const and: Prisma.LeadWhereInput[] = [{ organizationId: actor.organizationId }, leadVisibilityWhere(actor)];
    const now = new Date();

    if (!f.includeOptedOut) and.push({ whatsappOptedOut: false });

    const q = f.q?.trim();
    if (q) {
      const or: Prisma.LeadWhereInput[] = [
        { fullName: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];
      const digits = q.replace(/\D/g, '');
      if (digits.length >= 3) {
        or.push({ phone: { contains: digits } }, { phoneNormalized: { contains: digits } });
      }
      const leadNumber = /^(ld-?)?0*(\d{1,9})$/i.exec(q)?.[2];
      if (leadNumber) or.push({ leadNumber: Number(leadNumber) });
      and.push({ OR: or });
    }

    if (f.projectIds?.length) and.push(withNone('projectId', f.projectIds, NO_PROJECT));
    if (f.assignedToIds?.length) and.push(withNone('assignedToId', f.assignedToIds, UNASSIGNED));
    if (f.statuses?.length) and.push({ status: { in: f.statuses } });
    if (f.progressStages?.length) and.push({ progressStage: { in: f.progressStages } });
    if (f.temperatures?.length) and.push({ leadTemperature: { in: f.temperatures } });
    if (f.sources?.length) and.push({ source: { in: f.sources } });
    if (f.purposes?.length) and.push({ purpose: { in: f.purposes } });
    if (f.visitStatuses?.length) {
      // An unset visit status reads as "not scheduled".
      and.push(
        f.visitStatuses.includes(VisitStatus.NOT_SCHEDULED)
          ? { OR: [{ visitStatus: { in: f.visitStatuses } }, { visitStatus: null }] }
          : { visitStatus: { in: f.visitStatuses } },
      );
    }
    if (f.bookingStatuses?.length) {
      and.push(
        f.bookingStatuses.includes(BookingStatus.NOT_BOOKED)
          ? { OR: [{ bookingStatus: { in: f.bookingStatuses } }, { bookingStatus: null }] }
          : { bookingStatus: { in: f.bookingStatuses } },
      );
    }

    switch (f.followUpDue) {
      case 'OVERDUE':
        and.push({ nextFollowUpAt: { lt: now } });
        break;
      case 'TODAY':
        and.push({ nextFollowUpAt: { gte: businessDayStartInstant(now), lte: businessDayEndInstant(now) } });
        break;
      case 'NEXT_7_DAYS':
        and.push({ nextFollowUpAt: { gte: now, lte: new Date(businessDayEndInstant(now).getTime() + 7 * DAY_MS) } });
        break;
      case 'NOT_SET':
        and.push({ nextFollowUpAt: null });
        break;
    }
    if (f.nextFollowUpFrom) and.push({ nextFollowUpAt: { gte: businessDayStartInstant(f.nextFollowUpFrom) } });
    if (f.nextFollowUpTo) and.push({ nextFollowUpAt: { lte: businessDayEndInstant(f.nextFollowUpTo) } });

    if (f.notContactedForDays) {
      const cutoff = new Date(now.getTime() - f.notContactedForDays * DAY_MS);
      and.push({ OR: [{ lastContactedAt: null }, { lastContactedAt: { lt: cutoff } }] });
    }
    if (f.noFollowUpSentForDays) {
      const cutoff = new Date(now.getTime() - f.noFollowUpSentForDays * DAY_MS);
      and.push({
        broadcastRecipients: { none: { status: WhatsAppBroadcastRecipientStatus.SENT, sentAt: { gte: cutoff } } },
      });
    }

    if (f.createdFrom) and.push({ createdAt: { gte: businessDayStartInstant(f.createdFrom) } });
    if (f.createdTo) and.push({ createdAt: { lte: businessDayEndInstant(f.createdTo) } });

    // Budget ranges overlap; a lead with only one end set is treated as that single amount.
    if (f.budgetMin != null) {
      and.push({ OR: [{ budgetMax: { gte: f.budgetMin } }, { budgetMax: null, budgetMin: { gte: f.budgetMin } }] });
    }
    if (f.budgetMax != null) {
      and.push({ OR: [{ budgetMin: { lte: f.budgetMax } }, { budgetMin: null, budgetMax: { lte: f.budgetMax } }] });
    }

    if (f.city?.trim()) and.push({ city: { contains: f.city.trim(), mode: 'insensitive' } });
    if (f.unitType?.trim()) and.push({ unitType: { contains: f.unitType.trim(), mode: 'insensitive' } });

    if (f.whatsappChat === 'HAS_CHAT') and.push({ whatsappMessages: { some: {} } });
    if (f.whatsappChat === 'NO_CHAT') and.push({ whatsappMessages: { none: {} } });

    return { AND: and };
  }
}

/** `field IN ids`, where one special value in the list stands for "field IS NULL". */
function withNone(field: 'projectId' | 'assignedToId', ids: string[], none: string): Prisma.LeadWhereInput {
  const real = ids.filter((id) => id !== none);
  const or: Prisma.LeadWhereInput[] = [];
  if (real.length) or.push({ [field]: { in: real } });
  if (ids.includes(none)) or.push({ [field]: null });
  return { OR: or };
}
