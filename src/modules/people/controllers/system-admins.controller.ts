import { Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { NotificationType, UserAuditAction, UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { PrismaService } from '../../../prisma/prisma.service';
import { AccessService } from '../../../common/access/access.service';
import { legacyRoleFor } from '../../../common/access/designations';
import { SetSystemAdminDto } from '../dto/people.dto';
import { TeamNotifierService } from '../services/team-notifier.service';

/** Only the Super Admin (the platform team) decides who is an organization's system admin. */
@ApiTags('super-admin')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
@Controller('super-admin/organizations/:organizationId/people')
export class SystemAdminsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly notifier: TeamNotifierService,
  ) {}

  @Get()
  @ApiOperation({ summary: "An organization's people, with their designation and system-admin flag" })
  list(@Param('organizationId', ParseUUIDPipe) organizationId: string) {
    return this.prisma.user.findMany({
      where: { organizationId, isDeleted: false, role: { not: UserRole.SUPER_ADMIN } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        isActive: true,
        isSystemAdmin: true,
        designation: { select: { code: true, name: true, level: true } },
      },
      orderBy: [{ isSystemAdmin: 'desc' }, { firstName: 'asc' }],
    });
  }

  @Patch(':userId/system-admin')
  @ApiOperation({ summary: 'Make someone a system admin of their organization, or take it away' })
  async setSystemAdmin(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: SetSystemAdminDto,
  ) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, organizationId, isDeleted: false, role: { not: UserRole.SUPER_ADMIN } },
      select: { id: true, firstName: true, lastName: true, isSystemAdmin: true, designation: { select: { code: true } } },
    });
    if (!user) throw new NotFoundException('Person not found in that organization');
    if (user.isSystemAdmin !== dto.isSystemAdmin) {
      await this.prisma.$transaction([
        this.prisma.user.update({
          where: { id: userId },
          data: { isSystemAdmin: dto.isSystemAdmin, role: legacyRoleFor(user.designation?.code, dto.isSystemAdmin) },
        }),
        this.prisma.userAuditLog.create({
          data: {
            action: dto.isSystemAdmin ? UserAuditAction.SYSTEM_ADMIN_GRANTED : UserAuditAction.SYSTEM_ADMIN_REVOKED,
            performedById: actor.userId,
            targetUserId: userId,
          },
        }),
      ]);
      this.access.invalidateOrganization(organizationId);
      const name = `${user.firstName} ${user.lastName}`.trim();
      await this.notifier.notifyUsers([userId, ...(await this.notifier.mdIds(organizationId))], {
        organizationId,
        type: NotificationType.SYSTEM_ADMIN_CHANGE,
        title: dto.isSystemAdmin ? 'System admin added' : 'System admin removed',
        message: dto.isSystemAdmin
          ? `${name} is now a system admin and can change anything in the organization.`
          : `${name} is no longer a system admin.`,
      });
    }
    return { id: userId, isSystemAdmin: dto.isSystemAdmin };
  }
}
