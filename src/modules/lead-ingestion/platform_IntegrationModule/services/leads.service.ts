import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import { LeadQueryDto } from '../dto/lead-query.dto';
import { AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';

// Assumption (flagged to the user, not yet confirmed either way):
// these three roles see only leads assigned to them; everyone else
// (MANAGER and above) sees all leads in the org.
const SELF_SCOPED_ROLES: UserRole[] = [
  UserRole.AGENT,
  UserRole.PRESALES,
  UserRole.POSTSALES,
];

@Injectable()
export class LeadsService {
  constructor(private readonly prisma: PrismaService) {}

  async findAllForOrg(
    organizationId: string,
    query: LeadQueryDto,
    user: AuthenticatedUser,
  ) {

     console.log('HIT WITH QUERY-----------------------------------------------------------------:', query);
    const where: Prisma.LeadWhereInput = { organizationId };

    if (SELF_SCOPED_ROLES.includes(user.role)) {
      where.assignedToId = user.userId;
    }

    if (query.source) where.source = query.source;
    if (query.status) where.status = query.status;
    if (query.fromDate || query.toDate) {
      where.createdAt = {
        ...(query.fromDate ? { gte: new Date(query.fromDate) } : {}),
        ...(query.toDate ? { lte: new Date(query.toDate) } : {}),
      };
    }

    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;

    const [items, total] = await Promise.all([
      this.prisma.lead.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.lead.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  async findOneForOrg(
    id: string,
    organizationId: string,
    user: AuthenticatedUser,
  ) {
          console.log('Get All Leads--------------------:'); // add this

    const where: Prisma.LeadWhereInput = { id, organizationId };

    if (SELF_SCOPED_ROLES.includes(user.role)) {
      where.assignedToId = user.userId;
    }

    const lead = await this.prisma.lead.findFirst({ where });

    if (!lead) {
      throw new NotFoundException('Lead not found');
    }

    return lead;
  }
}
