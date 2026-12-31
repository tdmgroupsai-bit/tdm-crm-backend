import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  LeadActivityType,
  LeadStatus,
  LeaveStatus,
  NotificationType,
  Prisma,
  TaskStatus,
  User,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import { hasPermission, isBelowActor, isOrgWide, teamUserIds } from '../access/access.util';
import { HierarchyService } from '../access/hierarchy.service';
import { AccessService } from '../access/access.service';

/**
 * Appended to a deleted user's email (and employee code) so the original
 * value is free again — the same person can later be re-added as a brand-new
 * account without tripping the per-organization unique constraints.
 */
const DELETED_MARKER = '#deleted-';

/** Strips the deletion marker, giving back the email / employee code the user actually had. */
export function stripDeletedMarker(value: string): string {
  const i = value.indexOf(DELETED_MARKER);
  return i === -1 ? value : value.slice(0, i);
}

const SALES_ROLES: UserRole[] = [UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT];
const OPEN_LEAD_STATUSES: LeadStatus[] = [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS];

// Legacy rule, for actors without an access profile (jobs, tests): which roles
// each role may delete. Managers are further limited to their own direct
// reports (see getDeletableUser). Signed-in people go by designation instead:
// `users.move` and the person strictly below them in the reporting tree.
const DELETABLE_ROLES: Record<UserRole, UserRole[]> = {
  SUPER_ADMIN: [UserRole.ADMIN, UserRole.MANAGER, ...SALES_ROLES],
  ADMIN: [UserRole.MANAGER, ...SALES_ROLES],
  MANAGER: SALES_ROLES,
  PRESALES: [],
  POSTSALES: [],
  AGENT: [],
};

const candidateSelect = { id: true, firstName: true, lastName: true, email: true, role: true } as const;
type Candidate = Prisma.UserGetPayload<{ select: typeof candidateSelect }>;

export interface DeletionImpact {
  user: Candidate;
  /** NEW / ASSIGNED / IN_PROGRESS leads — converted and lost leads stay on the archived account as history. */
  openLeads: number;
  /** PENDING tasks owned by the user. */
  openTasks: number;
  directReports: (Candidate & { isActive: boolean })[];
  /** Who can take over the open leads + tasks (empty when there's nothing to hand over). */
  workCandidates: Candidate[];
  /** Managers who can take over the direct reports (empty when there are none). */
  managerCandidates: Candidate[];
}

export interface DeletionOptions {
  reason?: string;
  /** Required when the user still has open leads or pending tasks. */
  reassignWorkToId?: string;
  /** Required when the user still has direct reports. */
  reassignTeamToId?: string;
}

/**
 * Deletes a user account by archiving it rather than removing the row.
 *
 * Everything the user did stays readable for Admins afterwards — attendance,
 * lead activity, audit trail, closed leads, completed tasks — and nothing
 * historical can block the delete. What the organization still needs from the
 * account is handed over first:
 *  - open leads and pending tasks go to `reassignWorkToId`;
 *  - direct reports move to the manager `reassignTeamToId`.
 * The admin picks both in the delete dialog (driven by getImpact()).
 *
 * The archived account can never sign in again, and its email / employee code
 * are released so the same person can be re-added later as a fresh account.
 */
@Injectable()
export class UserDeletionService {
  private readonly logger = new Logger(UserDeletionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchy: HierarchyService,
    private readonly access: AccessService,
  ) {}

  /**
   * Loads a deletable user, enforcing org scoping and the hierarchy: needs
   * `users.move`, and the person must be strictly below the actor in the
   * reporting tree (the MD / a system admin may delete anyone but
   * themself). Only a system admin (or the Super Admin) can delete another
   * system admin.
   */
  async getDeletableUser(actor: AuthenticatedUser, id: string): Promise<User> {
    const target = await this.prisma.user.findUnique({ where: { id } });

    if (!target || target.isDeleted || target.organizationId !== actor.organizationId) {
      throw new NotFoundException('User not found');
    }
    if (target.id === actor.userId) {
      throw new ForbiddenException('You cannot delete your own account');
    }
    if (actor.access) {
      if (!hasPermission(actor, 'users.move')) {
        throw new ForbiddenException('Your designation does not allow you to delete people');
      }
      if (target.role === UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('A Super Admin account cannot be deleted here');
      }
      if (target.isSystemAdmin && !actor.access.isSystemAdmin && actor.role !== UserRole.SUPER_ADMIN) {
        throw new ForbiddenException('Only a system admin can delete another system admin');
      }
      if (!isOrgWide(actor) && !isBelowActor(actor, target.id)) {
        throw new NotFoundException('Team member not found in your team');
      }
      return target;
    }
    if (!DELETABLE_ROLES[actor.role].includes(target.role)) {
      throw new ForbiddenException(`A ${actor.role} cannot delete an account with role ${target.role}`);
    }
    if (actor.role === UserRole.MANAGER && target.managerId !== actor.userId) {
      throw new NotFoundException('Team member not found under your management');
    }

    return target;
  }

  async getImpact(actor: AuthenticatedUser, target: User): Promise<DeletionImpact> {
    const [openLeads, openTasks, directReports] = await Promise.all([
      this.countOpenLeads(target.id),
      this.countOpenTasks(target.id),
      this.prisma.user.findMany({
        where: { managerId: target.id, isDeleted: false },
        select: { ...candidateSelect, isActive: true },
        orderBy: { firstName: 'asc' },
      }),
    ]);

    const [workCandidates, managerCandidates] = await Promise.all([
      openLeads + openTasks > 0 ? this.findWorkCandidates(actor, target) : [],
      directReports.length > 0 ? this.findManagerCandidates(actor, target) : [],
    ]);

    return {
      user: {
        id: target.id,
        firstName: target.firstName,
        lastName: target.lastName,
        email: target.email,
        role: target.role,
      },
      openLeads,
      openTasks,
      directReports,
      workCandidates,
      managerCandidates,
    };
  }

  async deleteUser(actor: AuthenticatedUser, target: User, options: DeletionOptions): Promise<void> {
    const id = target.id;

    const [openLeads, openTasks, directReportCount] = await Promise.all([
      this.countOpenLeads(id),
      this.countOpenTasks(id),
      this.prisma.user.count({ where: { managerId: id, isDeleted: false } }),
    ]);

    let workOwner: Candidate | null = null;
    if (openLeads + openTasks > 0) {
      if (!options.reassignWorkToId) {
        throw new BadRequestException(
          `This user still has ${openLeads} open lead(s) and ${openTasks} pending task(s). Choose who should take them over.`,
        );
      }
      workOwner =
        (await this.findWorkCandidates(actor, target, options.reassignWorkToId))[0] ?? null;
      if (!workOwner) {
        throw new BadRequestException('The selected user cannot take over these leads and tasks');
      }
    }

    let newManager: Candidate | null = null;
    if (directReportCount > 0) {
      if (!options.reassignTeamToId) {
        throw new BadRequestException(
          `This manager still has ${directReportCount} team member(s). Choose another manager to move them to.`,
        );
      }
      newManager =
        (await this.findManagerCandidates(actor, target, options.reassignTeamToId))[0] ?? null;
      if (!newManager) {
        throw new BadRequestException('The selected manager cannot take over this team');
      }
    }

    const now = new Date();
    const targetName = `${target.firstName} ${target.lastName}`;

    await this.prisma.$transaction(async (tx) => {
      // --- Hand over open leads -------------------------------------------
      const leads = await tx.lead.findMany({
        where: { assignedToId: id, status: { in: OPEN_LEAD_STATUSES } },
        select: { id: true, status: true },
      });
      if (leads.length > 0) {
        if (workOwner) {
          const workOwnerName = `${workOwner.firstName} ${workOwner.lastName}`;
          const leadIds = leads.map((l) => l.id);
          // Matches LeadsService.assign: a NEW lead becomes ASSIGNED once it has an owner.
          await tx.lead.updateMany({
            where: { id: { in: leadIds }, status: LeadStatus.NEW },
            data: { status: LeadStatus.ASSIGNED },
          });
          await tx.lead.updateMany({
            where: { id: { in: leadIds } },
            data: { assignedToId: workOwner.id, assignedAt: now },
          });
          await tx.leadActivityLog.createMany({
            data: leadIds.map((leadId) => ({
              leadId,
              type: LeadActivityType.REASSIGNED,
              description: `Lead reassigned from ${targetName} to ${workOwnerName} by ${actor.email} (previous owner's account was deleted)`,
              performedById: actor.userId,
              metadata: { previousAssigneeId: id, newAssigneeId: workOwner.id, reason: 'USER_DELETED' },
            })),
          });
        } else {
          // Only reachable if a lead landed between the count above and this
          // transaction — put it back in the unassigned pool rather than
          // leave it on an account nobody can open.
          await tx.lead.updateMany({
            where: { id: { in: leads.map((l) => l.id) } },
            data: { assignedToId: null, assignedAt: null, status: LeadStatus.NEW },
          });
        }
      }

      // --- Hand over pending tasks ----------------------------------------
      await tx.task.updateMany({
        where: { userId: id, status: TaskStatus.PENDING },
        data: workOwner ? { userId: workOwner.id } : { status: TaskStatus.CANCELLED },
      });

      // --- Move the team ----------------------------------------------------
      if (newManager) {
        await tx.user.updateMany({
          where: { managerId: id, isDeleted: false },
          data: { managerId: newManager.id },
        });
      }

      // --- Detach live configuration -------------------------------------
      await tx.projectManager.deleteMany({ where: { managerId: id } });
      await tx.projectPresales.deleteMany({ where: { presalesId: id } });
      await tx.leadAllocationState.updateMany({
        where: { lastAssignedUserId: id },
        data: { lastAssignedUserId: null },
      });
      await tx.leaveRequest.updateMany({
        where: { userId: id, status: LeaveStatus.PENDING },
        data: { status: LeaveStatus.CANCELLED },
      });

      // --- Kill every way back in ----------------------------------------
      await tx.refreshToken.deleteMany({ where: { userId: id } });
      await tx.personalAccessToken.deleteMany({ where: { userId: id } });
      await tx.verificationToken.deleteMany({ where: { userId: id } });
      await tx.passwordResetOtp.deleteMany({ where: { userId: id } });
      await tx.notification.deleteMany({ where: { userId: id } });

      // --- Archive the account -------------------------------------------
      const suffix = `${DELETED_MARKER}${now.getTime()}`;
      await tx.user.update({
        where: { id },
        data: {
          isDeleted: true,
          deletedAt: now,
          isActive: false,
          email: `${target.email}${suffix}`,
          employeeCode: target.employeeCode ? `${target.employeeCode}${suffix}` : null,
        },
      });

      await tx.userAuditLog.create({
        data: {
          action: 'ADMIN_DELETED', // reused enum value — covers every role, see metadata.role
          performedById: actor.userId,
          targetUserId: id,
          reason: options.reason,
          metadata: {
            role: target.role,
            email: target.email,
            leadsReassigned: workOwner ? leads.length : 0,
            tasksReassigned: workOwner ? openTasks : 0,
            reassignedWorkToId: workOwner?.id ?? null,
            teamMovedToId: newManager?.id ?? null,
          },
        },
      });

      // --- The reporting tree changed (the account left it, its team moved)
      await this.hierarchy.rebuild(target.organizationId, tx);

      // --- Tell the people who picked up the work ------------------------
      if (workOwner) {
        await tx.notification.create({
          data: {
            organizationId: target.organizationId,
            userId: workOwner.id,
            type: NotificationType.GENERIC,
            title: 'Work handed over to you',
            message: `${targetName}'s account was deleted. ${leads.length} open lead(s) and ${openTasks} pending task(s) are now yours.`,
          },
        });
      }
      if (newManager && newManager.id !== workOwner?.id) {
        await tx.notification.create({
          data: {
            organizationId: target.organizationId,
            userId: newManager.id,
            type: NotificationType.GENERIC,
            title: 'Team members moved to you',
            message: `${targetName}'s account was deleted. ${directReportCount} team member(s) now report to you.`,
          },
        });
      }
    }, { timeout: 30_000 });
    this.access.invalidateOrganization(target.organizationId);

    this.logger.warn(
      `User ${id} (${target.email}, role ${target.role}) deleted by ${actor.userId}.` +
        (options.reason ? ` Reason: ${options.reason}` : ''),
    );
  }

  private countOpenLeads(userId: string) {
    return this.prisma.lead.count({ where: { assignedToId: userId, status: { in: OPEN_LEAD_STATUSES } } });
  }

  private countOpenTasks(userId: string) {
    return this.prisma.task.count({ where: { userId, status: TaskStatus.PENDING } });
  }

  /**
   * Active users who can take over the target's open leads and tasks: the
   * actor or anyone in their team (anyone in the sales hierarchy for the MD /
   * a system admin). Hot platform leads are handed over like any other lead.
   */
  private async findWorkCandidates(actor: AuthenticatedUser, target: User, onlyId?: string): Promise<Candidate[]> {
    const eligible: Prisma.UserWhereInput = actor.access
      ? isOrgWide(actor)
        ? { role: { not: UserRole.SUPER_ADMIN }, designationId: { not: null } }
        : { id: { in: teamUserIds(actor) } }
      : // Legacy rule: a Manager keeps it or gives it to their direct reports; Admins pick anyone selling.
        actor.role === UserRole.MANAGER
        ? { OR: [{ id: actor.userId }, { managerId: actor.userId, role: { in: SALES_ROLES } }] }
        : { role: { in: [UserRole.MANAGER, ...SALES_ROLES] } };

    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        AND: [eligible, { id: { not: target.id } }, ...(onlyId ? [{ id: onlyId }] : [])],
      },
      select: candidateSelect,
      orderBy: [{ role: 'asc' }, { firstName: 'asc' }],
    });
  }

  /**
   * Active people who can take over the target's team: the actor or someone
   * in their team (anyone for the MD / a system admin), outside the target's
   * own subtree (that would loop the tree) and senior to every one of the
   * target's direct reports.
   */
  private async findManagerCandidates(actor: AuthenticatedUser, target: User, onlyId?: string): Promise<Candidate[]> {
    if (!actor.access) {
      // Legacy rule: any other active Manager in the org.
      return this.prisma.user.findMany({
        where: {
          organizationId: actor.organizationId,
          role: UserRole.MANAGER,
          isActive: true,
          isDeleted: false,
          AND: [{ id: { not: target.id } }, ...(onlyId ? [{ id: onlyId }] : [])],
        },
        select: candidateSelect,
        orderBy: { firstName: 'asc' },
      });
    }

    const [targetSubtree, reports] = await Promise.all([
      this.hierarchy.subtreeIds(target.id),
      this.prisma.user.findMany({
        where: { managerId: target.id, isDeleted: false },
        select: { designation: { select: { level: true } } },
      }),
    ]);
    const reportLevels = reports.map((r) => r.designation?.level).filter((l): l is number => typeof l === 'number');
    const mostSeniorReport = reportLevels.length ? Math.min(...reportLevels) : null;

    return this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        role: { not: UserRole.SUPER_ADMIN },
        AND: [
          isOrgWide(actor) ? { designationId: { not: null } } : { id: { in: teamUserIds(actor) } },
          { id: { notIn: [target.id, ...targetSubtree] } },
          ...(mostSeniorReport !== null ? [{ designation: { level: { lt: mostSeniorReport } } }] : []),
          ...(onlyId ? [{ id: onlyId }] : []),
        ],
      },
      select: candidateSelect,
      orderBy: { firstName: 'asc' },
    });
  }
}
