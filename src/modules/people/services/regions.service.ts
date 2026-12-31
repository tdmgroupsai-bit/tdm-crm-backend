import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { hasPermission, isOrgWide } from '../../../common/access/access.util';
import { TeamNotifierService } from './team-notifier.service';
import { UpdateTerritoryDto } from '../dto/people.dto';

/** Regions (created by the MD) and the segments inside them (the MD, or that region's RSH). */
@Injectable()
export class RegionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: TeamNotifierService,
  ) {}

  list(organizationId: string) {
    return this.prisma.region.findMany({
      where: { organizationId },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        isActive: true,
        segments: { select: { id: true, name: true, isActive: true }, orderBy: { name: 'asc' } },
        _count: { select: { users: { where: { isDeleted: false } } } },
      },
    });
  }

  async createRegion(actor: AuthenticatedUser, name: string) {
    if (!hasPermission(actor, 'regions.manage')) throw new ForbiddenException('Only the Managing Director can create regions');
    const region = await this.unique(() =>
      this.prisma.region.create({ data: { organizationId: actor.organizationId, name, createdById: actor.userId } }),
    );
    await this.notifier.notifyMdOfSystemAdminChange(actor, `Region "${name}" was created by a system admin.`);
    return { ...region, segments: [] };
  }

  async updateRegion(actor: AuthenticatedUser, id: string, dto: UpdateTerritoryDto) {
    if (!hasPermission(actor, 'regions.manage')) throw new ForbiddenException('Only the Managing Director can change regions');
    await this.findRegion(actor.organizationId, id);
    return this.unique(() => this.prisma.region.update({ where: { id }, data: { name: dto.name, isActive: dto.isActive } }));
  }

  async createSegment(actor: AuthenticatedUser, regionId: string, name: string) {
    const region = await this.findRegion(actor.organizationId, regionId);
    this.assertCanManageSegmentsIn(actor, region.id);
    const segment = await this.unique(() =>
      this.prisma.segment.create({ data: { organizationId: actor.organizationId, regionId: region.id, name, createdById: actor.userId } }),
    );
    await this.notifier.notifyMdOfSystemAdminChange(actor, `Segment "${name}" was created in ${region.name} by a system admin.`);
    return segment;
  }

  async updateSegment(actor: AuthenticatedUser, id: string, dto: UpdateTerritoryDto) {
    const segment = await this.prisma.segment.findFirst({ where: { id, organizationId: actor.organizationId } });
    if (!segment) throw new NotFoundException('Segment not found');
    this.assertCanManageSegmentsIn(actor, segment.regionId);
    return this.unique(() => this.prisma.segment.update({ where: { id }, data: { name: dto.name, isActive: dto.isActive } }));
  }

  private assertCanManageSegmentsIn(actor: AuthenticatedUser, regionId: string) {
    if (!hasPermission(actor, 'segments.manage')) {
      throw new ForbiddenException('Only the Managing Director or a Regional Sales Head can create segments');
    }
    if (!isOrgWide(actor) && actor.access?.regionId !== regionId) {
      throw new ForbiddenException('You can only manage segments in your own region');
    }
  }

  private async findRegion(organizationId: string, id: string) {
    const region = await this.prisma.region.findFirst({ where: { id, organizationId } });
    if (!region) throw new NotFoundException('Region not found');
    return region;
  }

  private async unique<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('That name is already taken');
      }
      throw error;
    }
  }
}
