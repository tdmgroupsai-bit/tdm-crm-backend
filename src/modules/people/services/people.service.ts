import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { DesignationTerritory, NotificationType, Prisma, UserAuditAction, UserRole, VerificationTokenType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { AccessService } from '../../../common/access/access.service';
import { HierarchyService } from '../../../common/access/hierarchy.service';
import { hasPermission, isBelowActor, isInActorTeam, isOrgWide } from '../../../common/access/access.util';
import { legacyRoleFor } from '../../../common/access/designations';
import { seedDefaultDesignations } from '../../../common/access/designation-seed';
import { MailService } from '../../mail/mail.service';
import { VerificationService } from '../../verification/verification.service';
import { CreatePersonDto, DeactivatePersonDto, MovePersonDto, UpdatePersonDto } from '../dto/people.dto';
import { TeamNotifierService } from './team-notifier.service';
import { TerritoryService } from './territory.service';
import { LeadRedistributionService, OPEN_LEAD_STATUSES } from './lead-redistribution.service';

const SALT_ROUNDS = 12;
type Db = PrismaService | Prisma.TransactionClient;

const DESIGNATION_SELECT = { id: true, code: true, name: true, level: true, territory: true, receivesLeads: true } as const;

const PERSON_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  employeeCode: true,
  photoUrl: true,
  isActive: true,
  isVerified: true,
  isSystemAdmin: true,
  managerId: true,
  dateOfJoining: true,
  createdAt: true,
  designation: { select: DESIGNATION_SELECT },
  region: { select: { id: true, name: true } },
  segment: { select: { id: true, name: true, regionId: true } },
  createdBy: {
    select: { id: true, firstName: true, lastName: true, designation: { select: { name: true } } },
  },
} satisfies Prisma.UserSelect;

type PersonRow = Prisma.UserGetPayload<{ select: typeof PERSON_SELECT }>;
type DesignationRow = { id: string; code: string; name: string; level: number; territory: DesignationTerritory; receivesLeads: boolean };

const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();

@Injectable()
export class PeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly hierarchy: HierarchyService,
    private readonly territory: TerritoryService,
    private readonly notifier: TeamNotifierService,
    private readonly redistribution: LeadRedistributionService,
    private readonly mail: MailService,
    private readonly verification: VerificationService,
    private readonly config: ConfigService,
  ) {}

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  /** The organization's designations, most senior first. */
  async designations(organizationId: string): Promise<DesignationRow[]> {
    await seedDefaultDesignations(this.prisma, organizationId);
    return this.prisma.designation.findMany({
      where: { organizationId },
      select: DESIGNATION_SELECT,
      orderBy: { level: 'asc' },
    });
  }

  /** MD and Directors see the whole tree; everyone else their own branch. */
  private seesWholeTree(actor: AuthenticatedUser): boolean {
    return isOrgWide(actor) || actor.access?.designationCode === 'DIRECTOR';
  }

  /**
   * Everyone the actor may see, flat (the web app builds the tree from
   * `managerId`), with what the actor may do on each person.
   */
  async orgChart(actor: AuthenticatedUser) {
    const whole = this.seesWholeTree(actor);
    const [people, designations, regions, openCounts] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          organizationId: actor.organizationId,
          isDeleted: false,
          role: { not: UserRole.SUPER_ADMIN },
          ...(whole ? {} : { id: { in: actor.access?.teamUserIds ?? [actor.userId] } }),
        },
        select: PERSON_SELECT,
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
      }),
      this.designations(actor.organizationId),
      this.prisma.region.findMany({
        where: { organizationId: actor.organizationId },
        select: { id: true, name: true, isActive: true, segments: { select: { id: true, name: true, isActive: true }, orderBy: { name: 'asc' } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.lead.groupBy({
        by: ['assignedToId'],
        where: { organizationId: actor.organizationId, status: { in: OPEN_LEAD_STATUSES }, assignedToId: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const open = new Map(openCounts.map((c) => [c.assignedToId, c._count._all]));
    const visible = new Set(people.map((p) => p.id));

    return {
      viewer: this.viewer(actor),
      designations,
      regions,
      people: people.map((p) => ({
        ...this.toPerson(p),
        // A manager outside what the viewer can see is cut off: the person shows as a root.
        managerId: p.managerId && visible.has(p.managerId) ? p.managerId : null,
        openLeads: open.get(p.id) ?? 0,
        ...this.actionsOn(actor, p),
      })),
    };
  }

  /**
   * Everyone active in the organization, names and places only — for picking
   * a collaborator from another team. Open to every signed-in member.
   */
  async directory(actor: AuthenticatedUser) {
    const people = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId, isActive: true, isDeleted: false, role: { not: UserRole.SUPER_ADMIN } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        designation: { select: { code: true, name: true, level: true } },
        region: { select: { name: true } },
        segment: { select: { name: true } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return people.map((p) => ({
      id: p.id,
      fullName: fullName(p),
      designation: p.designation,
      regionName: p.region?.name ?? null,
      segmentName: p.segment?.name ?? null,
    }));
  }

  /**
   * Who the actor may hand leads to: themself and everyone active in their
   * team (the whole organization for the MD / a system admin).
   */
  async assignable(actor: AuthenticatedUser) {
    const people = await this.prisma.user.findMany({
      where: {
        organizationId: actor.organizationId,
        isActive: true,
        isDeleted: false,
        role: { not: UserRole.SUPER_ADMIN },
        ...(isOrgWide(actor) ? {} : { id: { in: actor.access?.teamUserIds ?? [actor.userId] } }),
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        managerId: true,
        designation: { select: { code: true, name: true, level: true, receivesLeads: true } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return people.map((p) => ({
      id: p.id,
      fullName: fullName(p),
      managerId: p.managerId,
      designation: p.designation ? { code: p.designation.code, name: p.designation.name, level: p.designation.level } : null,
      receivesLeads: p.designation?.receivesLeads ?? false,
      isSelf: p.id === actor.userId,
    }));
  }

  /** What the signed-in person is, for the web app (navigation, buttons, vacancy banner). */
  async me(actor: AuthenticatedUser) {
    const user = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: PERSON_SELECT });
    if (!user) throw new NotFoundException('User not found');
    return {
      ...this.toPerson(user),
      ...this.viewer(actor),
      coveringFor: await this.coveringFor(actor),
    };
  }

  /**
   * Designations missing directly below the actor that they stand in for —
   * e.g. an RSH with SRMs reporting straight to them covers for the SSH.
   */
  async coveringFor(actor: AuthenticatedUser): Promise<{ designationCode: string; designationName: string; reportNames: string[] }[]> {
    const level = actor.access?.level;
    if (!level) return [];
    const [reports, designations] = await Promise.all([
      this.prisma.user.findMany({
        where: { managerId: actor.userId, isActive: true, isDeleted: false },
        select: { firstName: true, lastName: true, designation: { select: { level: true } } },
      }),
      this.prisma.designation.findMany({
        where: { organizationId: actor.organizationId },
        select: { code: true, name: true, level: true },
        orderBy: { level: 'asc' },
      }),
    ]);
    // Only the levels with a head who passes work on (RSH, SSH) count as a gap.
    const headed = new Set(['DIRECTOR', 'RSH', 'SSH']);
    const missing = new Map<string, { designationCode: string; designationName: string; reportNames: string[] }>();
    for (const r of reports) {
      const reportLevel = r.designation?.level;
      if (!reportLevel) continue;
      for (const d of designations) {
        if (d.level > level && d.level < reportLevel && headed.has(d.code)) {
          const entry = missing.get(d.code) ?? { designationCode: d.code, designationName: d.name, reportNames: [] };
          entry.reportNames.push(fullName(r));
          missing.set(d.code, entry);
        }
      }
    }
    return [...missing.values()];
  }

  async detail(actor: AuthenticatedUser, id: string) {
    const person = await this.loadVisible(actor, id);
    const [seniors, directReports, history, openLeads, projects] = await Promise.all([
      this.hierarchy.seniors(id),
      this.prisma.user.findMany({
        where: { managerId: id, isDeleted: false },
        select: { id: true, firstName: true, lastName: true, isActive: true, designation: { select: { name: true, level: true } } },
        orderBy: { firstName: 'asc' },
      }),
      this.prisma.userAuditLog.findMany({
        where: { targetUserId: id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: {
          id: true,
          action: true,
          reason: true,
          metadata: true,
          createdAt: true,
          performedBy: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      this.prisma.lead.count({ where: { assignedToId: id, status: { in: OPEN_LEAD_STATUSES } } }),
      this.prisma.projectManager.findMany({ where: { managerId: id }, select: { project: { select: { id: true, name: true } } } }),
    ]);
    return {
      ...this.toPerson(person),
      ...this.actionsOn(actor, person),
      openLeads,
      projects: projects.map((p) => p.project),
      seniors: seniors.map((s) => ({ id: s.id, name: fullName(s), designationName: s.designationName, isActive: s.isActive })),
      directReports: directReports.map((r) => ({ id: r.id, name: fullName(r), designationName: r.designation?.name ?? null, isActive: r.isActive })),
      history: history.map((h) => ({ ...h, performedBy: { id: h.performedBy.id, name: fullName(h.performedBy) } })),
    };
  }

  // ---------------------------------------------------------------------------
  // Adding and editing
  // ---------------------------------------------------------------------------

  async create(actor: AuthenticatedUser, dto: CreatePersonDto) {
    this.assertPermission(actor, 'users.manage', 'add people');
    const designation = await this.loadDesignation(actor.organizationId, dto.designationId);
    this.assertCanGiveDesignation(actor, designation);

    const manager = await this.validateManager(actor, designation, dto.managerId ?? null);
    const territory = await this.validateTerritory(actor.organizationId, designation, manager, dto.regionId, dto.segmentId);

    const email = dto.email.toLowerCase();
    const existing = await this.prisma.user.findUnique({
      where: { organizationId_email: { organizationId: actor.organizationId, email } },
      select: { id: true },
    });
    if (existing) throw new ConflictException('Someone with this email already exists in your organization');
    if (dto.employeeCode) await this.assertEmployeeCodeFree(actor.organizationId, dto.employeeCode);
    if (dto.projectIds?.length) await this.assertProjects(actor.organizationId, dto.projectIds);

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);
    const created = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          organizationId: actor.organizationId,
          email,
          passwordHash,
          firstName: dto.firstName,
          lastName: dto.lastName,
          phone: dto.phone,
          employeeCode: dto.employeeCode || null,
          role: legacyRoleFor(designation.code, false),
          designationId: designation.id,
          managerId: manager?.id ?? null,
          regionId: territory.regionId,
          segmentId: territory.segmentId,
          dateOfJoining: dto.dateOfJoining ? new Date(dto.dateOfJoining) : null,
          createdById: actor.userId,
          isVerified: false,
          isTemporaryPassword: true,
        },
        select: { id: true, email: true, firstName: true },
      });
      if (dto.projectIds?.length) {
        await tx.projectManager.createMany({
          data: dto.projectIds.map((projectId) => ({ projectId, managerId: user.id, assignedById: actor.userId })),
          skipDuplicates: true,
        });
      }
      await this.hierarchy.rebuild(actor.organizationId, tx);
      await this.territory.syncSubtree(actor.organizationId, user.id, tx);
      await tx.userAuditLog.create({
        data: {
          action: UserAuditAction.USER_CREATED,
          performedById: actor.userId,
          targetUserId: user.id,
          metadata: { designation: designation.code, managerId: manager?.id ?? null },
        },
      });
      return user;
    });
    this.access.invalidateOrganization(actor.organizationId);
    await this.refreshActorTeam(actor);

    const actorLabel = await this.actorLabel(actor);
    const message = `${fullName(dto)} (${designation.name}) was added${manager ? ` under ${fullName(manager)}` : ''} by ${actorLabel}.`;
    await this.notifier.notifyChain(
      created.id,
      { organizationId: actor.organizationId, type: NotificationType.USER_ADDED, title: 'New team member', message },
      actor.userId,
    );
    await this.notifier.notifyMdOfSystemAdminChange(actor, message);

    const emailDelivery = await this.sendInvite(actor.organizationId, created, designation.name, dto.password);
    return { ...(await this.detail(actor, created.id)), emailDelivery };
  }

  async update(actor: AuthenticatedUser, id: string, dto: UpdatePersonDto) {
    this.assertPermission(actor, 'users.manage', 'edit people');
    const person = await this.loadManageable(actor, id);
    const data: Prisma.UserUpdateInput = {};
    const changed: string[] = [];

    if (dto.firstName !== undefined && dto.firstName !== person.firstName) (data.firstName = dto.firstName), changed.push('first name');
    if (dto.lastName !== undefined && dto.lastName !== person.lastName) (data.lastName = dto.lastName), changed.push('last name');
    if (dto.phone !== undefined && dto.phone !== person.phone) (data.phone = dto.phone), changed.push('phone');
    if (dto.employeeCode !== undefined && dto.employeeCode !== person.employeeCode) {
      if (dto.employeeCode) await this.assertEmployeeCodeFree(actor.organizationId, dto.employeeCode, id);
      data.employeeCode = dto.employeeCode;
      changed.push('employee code');
    }
    if (dto.dateOfJoining !== undefined) {
      data.dateOfJoining = dto.dateOfJoining ? new Date(dto.dateOfJoining) : null;
      changed.push('date of joining');
    }

    const territoryKind = person.designation?.territory ?? DesignationTerritory.NONE;
    let territoryChanged = false;
    if (dto.regionId !== undefined && dto.regionId !== person.region?.id) {
      if (territoryKind !== DesignationTerritory.REGION) {
        throw new BadRequestException(`A ${person.designation?.name ?? 'person'} takes their region from the person they report to`);
      }
      if (dto.regionId) await this.loadRegion(actor.organizationId, dto.regionId);
      data.region = dto.regionId ? { connect: { id: dto.regionId } } : { disconnect: true };
      territoryChanged = true;
      changed.push('region');
    }
    if (dto.segmentId !== undefined && dto.segmentId !== person.segment?.id) {
      if (territoryKind !== DesignationTerritory.SEGMENT) {
        throw new BadRequestException(`A ${person.designation?.name ?? 'person'} takes their segment from the person they report to`);
      }
      if (dto.segmentId) {
        const manager = person.managerId ? await this.prisma.user.findUnique({ where: { id: person.managerId }, select: { regionId: true } }) : null;
        const segment = await this.loadSegment(actor.organizationId, dto.segmentId);
        if (manager?.regionId && segment.regionId !== manager.regionId) {
          throw new BadRequestException('That segment is in a different region from the person they report to');
        }
      }
      data.segment = dto.segmentId ? { connect: { id: dto.segmentId } } : { disconnect: true };
      territoryChanged = true;
      changed.push('segment');
    }
    if (dto.projectIds) {
      await this.assertProjects(actor.organizationId, dto.projectIds);
      changed.push('projects');
    }

    await this.prisma.$transaction(async (tx) => {
      if (Object.keys(data).length) await tx.user.update({ where: { id }, data });
      if (dto.projectIds) {
        await tx.projectManager.deleteMany({ where: { managerId: id, projectId: { notIn: dto.projectIds } } });
        await tx.projectManager.createMany({
          data: dto.projectIds.map((projectId) => ({ projectId, managerId: id, assignedById: actor.userId })),
          skipDuplicates: true,
        });
      }
      if (territoryChanged) await this.territory.syncSubtree(actor.organizationId, id, tx);
      if (changed.length) {
        await tx.userAuditLog.create({
          data: { action: UserAuditAction.USER_UPDATED, performedById: actor.userId, targetUserId: id, metadata: { changed } },
        });
      }
    });
    this.access.invalidateOrganization(actor.organizationId);
    await this.refreshActorTeam(actor);
    if (changed.length) {
      await this.notifier.notifyMdOfSystemAdminChange(actor, `${fullName(person)}'s ${changed.join(', ')} changed by ${await this.actorLabel(actor)}.`);
    }
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------------------
  // Moving and deactivating
  // ---------------------------------------------------------------------------

  async move(actor: AuthenticatedUser, id: string, dto: MovePersonDto) {
    this.assertPermission(actor, 'users.move', 'move people between teams');
    const person = await this.loadManageable(actor, id);
    if (!person.isActive) throw new BadRequestException('Reactivate this person before moving them');
    if (dto.newManagerId === person.managerId) throw new BadRequestException('They already report to that person');

    const newManager = await this.loadActiveInTeam(actor, dto.newManagerId, 'The new manager');
    await this.hierarchy.assertNoCycle(id, newManager.id);
    this.assertReportsTo(person.designation, newManager);

    const oldManagerId = person.managerId;
    if (dto.leadsMode === 'REDISTRIBUTE_IN_OLD_TEAM' && !oldManagerId) {
      throw new BadRequestException('They have no current team to leave their leads with');
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        let redistributed = { moved: 0, perReceiver: [] as { userId: string; name: string; count: number }[] };
        if (dto.leadsMode === 'REDISTRIBUTE_IN_OLD_TEAM' && oldManagerId) {
          const leadIds = await this.redistribution.openLeadIds(id, tx);
          if (leadIds.length) {
            const oldTeam = await this.hierarchy.subtreeIds(oldManagerId, tx);
            const leaving = await this.hierarchy.subtreeIds(id, tx);
            let receivers = await this.redistribution.receiversIn(actor.organizationId, oldTeam, leaving, tx);
            if (receivers.length === 0) {
              const oldManager = await tx.user.findUniqueOrThrow({ where: { id: oldManagerId }, select: { id: true, firstName: true, lastName: true } });
              receivers = [oldManager];
            }
            redistributed = await this.redistribution.redistribute(actor, person, leadIds, receivers, 'moved to another team', tx);
          }
        }
        await tx.user.update({ where: { id }, data: { managerId: newManager.id } });
        await this.hierarchy.rebuild(actor.organizationId, tx);
        await this.territory.syncSubtree(actor.organizationId, id, tx);
        await tx.userAuditLog.create({
          data: {
            action: UserAuditAction.TEAM_MOVED,
            performedById: actor.userId,
            targetUserId: id,
            reason: dto.reason,
            metadata: {
              fromManagerId: oldManagerId,
              toManagerId: newManager.id,
              leadsMode: dto.leadsMode,
              leadsRedistributed: redistributed.moved,
              perReceiver: redistributed.perReceiver,
            },
          },
        });
        return redistributed;
      },
      { timeout: 60_000 },
    );
    this.access.invalidateOrganization(actor.organizationId);
    await this.refreshActorTeam(actor);

    const leadsText =
      dto.leadsMode === 'MOVE_WITH_PERSON'
        ? 'Their open leads moved with them.'
        : `${result.moved} open lead${result.moved === 1 ? '' : 's'} stayed with the old team (round robin).`;
    const message = `${fullName(person)} (${person.designation?.name ?? 'team member'}) now reports to ${fullName(newManager)}. ${leadsText}`;
    const notice = { organizationId: actor.organizationId, type: NotificationType.TEAM_CHANGED, title: 'Team change', message };
    await this.notifier.notifyUsers([id, oldManagerId, newManager.id], notice, actor.userId);
    await this.notifier.notifyChain(newManager.id, notice, actor.userId);
    await this.notifier.notifyMdOfSystemAdminChange(actor, message);
    return { ...(await this.detail(actor, id)), leadsRedistributed: result };
  }

  async deactivate(actor: AuthenticatedUser, id: string, dto: DeactivatePersonDto) {
    this.assertPermission(actor, 'users.move', 'deactivate people');
    const person = await this.loadManageable(actor, id);
    if (!person.isActive) throw new ConflictException('This person is already deactivated');

    const reports = await this.prisma.user.findMany({
      where: { managerId: id, isDeleted: false },
      select: { id: true, designation: { select: { level: true } } },
    });
    let newReportsManager: Awaited<ReturnType<PeopleService['loadActiveInTeam']>> | null = null;
    if (reports.length) {
      const targetId = dto.newManagerForReportsId ?? person.managerId;
      if (!targetId) throw new BadRequestException('Choose who their team reports to from now on');
      newReportsManager = await this.loadActiveInTeam(actor, targetId, 'The new manager for their team');
      if (await this.hierarchy.isInSubtree(id, newReportsManager.id)) {
        throw new BadRequestException('Their team cannot report to someone inside that same team');
      }
      for (const r of reports) {
        if (r.designation && newReportsManager.designation && newReportsManager.designation.level >= r.designation.level) {
          throw new BadRequestException(`${fullName(newReportsManager)} is not senior to everyone in their team`);
        }
      }
    }

    let assignTo: { id: string; firstName: string; lastName: string } | null = null;
    if (dto.leadsMode === 'ASSIGN_TO') {
      if (dto.assignToUserId === id) throw new BadRequestException('Choose someone else to take their leads');
      assignTo = await this.loadActiveInTeam(actor, dto.assignToUserId!, 'The person taking their leads');
    } else if (!person.managerId) {
      throw new BadRequestException('They have no team to share their leads with — pick one person instead');
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        const leadIds = await this.redistribution.openLeadIds(id, tx);
        let redistributed = { moved: 0, perReceiver: [] as { userId: string; name: string; count: number }[] };
        if (leadIds.length) {
          let receivers = assignTo ? [assignTo] : [];
          if (!assignTo && person.managerId) {
            const team = await this.hierarchy.subtreeIds(person.managerId, tx);
            receivers = await this.redistribution.receiversIn(actor.organizationId, team, [id], tx);
            if (receivers.length === 0) {
              receivers = [await tx.user.findUniqueOrThrow({ where: { id: person.managerId }, select: { id: true, firstName: true, lastName: true } })];
            }
          }
          redistributed = await this.redistribution.redistribute(actor, person, leadIds, receivers, 'previous owner deactivated', tx);
        }
        if (reports.length && newReportsManager) {
          await tx.user.updateMany({ where: { managerId: id, isDeleted: false }, data: { managerId: newReportsManager.id } });
        }
        await tx.user.update({ where: { id }, data: { isActive: false } });
        await tx.refreshToken.deleteMany({ where: { userId: id } });
        await tx.personalAccessToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
        await this.hierarchy.rebuild(actor.organizationId, tx);
        if (newReportsManager) {
          for (const r of reports) await this.territory.syncSubtree(actor.organizationId, r.id, tx);
        }
        await tx.userAuditLog.create({
          data: {
            action: UserAuditAction.DEACTIVATED_WITH_REASSIGNMENT,
            performedById: actor.userId,
            targetUserId: id,
            reason: dto.reason,
            metadata: {
              leadsMode: dto.leadsMode,
              leadsRedistributed: redistributed.moved,
              perReceiver: redistributed.perReceiver,
              reportsMovedTo: newReportsManager?.id ?? null,
              reportsMoved: reports.length,
            },
          },
        });
        return redistributed;
      },
      { timeout: 60_000 },
    );
    this.access.invalidateOrganization(actor.organizationId);
    await this.refreshActorTeam(actor);

    const message = `${fullName(person)} (${person.designation?.name ?? 'team member'}) was deactivated by ${await this.actorLabel(actor)}. ${result.moved} open lead${result.moved === 1 ? '' : 's'} reassigned${reports.length && newReportsManager ? `; their team now reports to ${fullName(newReportsManager)}` : ''}.`;
    await this.notifier.notifyChain(id, { organizationId: actor.organizationId, type: NotificationType.TEAM_CHANGED, title: 'Team member deactivated', message }, actor.userId);
    await this.notifier.notifyMdOfSystemAdminChange(actor, message);
    return { ...(await this.detail(actor, id)), leadsRedistributed: result };
  }

  async reactivate(actor: AuthenticatedUser, id: string) {
    this.assertPermission(actor, 'users.move', 'reactivate people');
    const person = await this.loadManageable(actor, id);
    if (person.isActive) throw new ConflictException('This person is already active');
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id }, data: { isActive: true } }),
      this.prisma.userAuditLog.create({ data: { action: UserAuditAction.ADMIN_REACTIVATED, performedById: actor.userId, targetUserId: id } }),
    ]);
    this.access.invalidateOrganization(actor.organizationId);
    await this.refreshActorTeam(actor);
    await this.notifier.notifyMdOfSystemAdminChange(actor, `${fullName(person)} was reactivated by ${await this.actorLabel(actor)}.`);
    return this.detail(actor, id);
  }

  async resendInvite(actor: AuthenticatedUser, id: string) {
    this.assertPermission(actor, 'users.manage', 'resend invites');
    const person = await this.loadManageable(actor, id);
    if (person.isVerified) throw new ConflictException('This person has already verified their account');
    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: actor.organizationId } });
    const token = await this.verification.issueToken(person.id, VerificationTokenType.USER_VERIFY);
    const emailDelivery = await this.mail.attempt(() =>
      this.mail.sendVerificationReminder({ to: person.email, name: person.firstName, orgName: organization.name, verifyUrl: this.verifyUrl(token), origin: 'organization' }),
    );
    return { emailDelivery };
  }

  // ---------------------------------------------------------------------------
  // Designation changes (called by ApprovalsService once approved)
  // ---------------------------------------------------------------------------

  /**
   * Checks a designation change can be made as things stand: the new
   * designation sits below whoever they will report to and above everyone
   * who reports to them. Returns what's needed to apply it.
   */
  async checkDesignationChange(organizationId: string, subjectId: string, toDesignationId: string, newManagerId?: string | null, db: Db = this.prisma) {
    const subject = await db.user.findFirst({
      where: { id: subjectId, organizationId, isDeleted: false },
      select: { ...PERSON_SELECT },
    });
    if (!subject) throw new NotFoundException('Person not found');
    if (!subject.isActive) throw new BadRequestException('This person is deactivated');
    const to = await this.loadDesignation(organizationId, toDesignationId, db);
    if (subject.designation?.id === to.id) throw new BadRequestException(`They are already a ${to.name}`);

    const managerId = newManagerId === undefined ? subject.managerId : newManagerId;
    let manager: { id: string; firstName: string; lastName: string; designation: { level: number; name: string } | null } | null = null;
    if (to.code === 'MD') {
      if (managerId) throw new BadRequestException('A Managing Director does not report to anyone');
    } else {
      if (!managerId) throw new BadRequestException('Choose who they will report to');
      manager = await db.user.findFirst({
        where: { id: managerId, organizationId, isActive: true, isDeleted: false },
        select: { id: true, firstName: true, lastName: true, designation: { select: { level: true, name: true } } },
      });
      if (!manager) throw new BadRequestException('The person they would report to is not an active member of your organization');
      if (manager.id === subjectId || (await this.hierarchy.isInSubtree(subjectId, manager.id, db))) {
        throw new BadRequestException('They cannot report to someone in their own team');
      }
      if (manager.designation && manager.designation.level >= to.level) {
        throw new BadRequestException(
          `A ${to.name} cannot report to a ${manager.designation.name} — pick a more senior person for them to report to`,
        );
      }
    }
    const blocking = await db.user.findMany({
      where: { managerId: subjectId, isDeleted: false, isActive: true, designation: { level: { lte: to.level } } },
      select: { firstName: true, lastName: true },
    });
    if (blocking.length) {
      throw new BadRequestException(
        `${blocking.map(fullName).join(', ')} report${blocking.length === 1 ? 's' : ''} to them and would not be junior to a ${to.name} — move them first`,
      );
    }
    return { subject, to, manager };
  }

  async applyDesignationChange(
    actor: AuthenticatedUser,
    subjectId: string,
    toDesignationId: string,
    newManagerId: string | null | undefined,
    approvalRequestId: string | null,
    db: Prisma.TransactionClient,
  ) {
    const { subject, to, manager } = await this.checkDesignationChange(actor.organizationId, subjectId, toDesignationId, newManagerId, db);
    await db.user.update({
      where: { id: subjectId },
      data: {
        designationId: to.id,
        role: legacyRoleFor(to.code, subject.isSystemAdmin),
        managerId: manager?.id ?? null,
      },
    });
    await this.hierarchy.rebuild(actor.organizationId, db);
    await this.territory.syncSubtree(actor.organizationId, subjectId, db);
    await db.userAuditLog.create({
      data: {
        action: UserAuditAction.DESIGNATION_CHANGED,
        performedById: actor.userId,
        targetUserId: subjectId,
        metadata: {
          from: subject.designation?.code ?? null,
          to: to.code,
          fromManagerId: subject.managerId,
          toManagerId: manager?.id ?? null,
          approvalRequestId,
        },
      },
    });
    return { subject, to, manager };
  }

  // ---------------------------------------------------------------------------
  // Rules
  // ---------------------------------------------------------------------------

  /**
   * The request's access profile was loaded before this change: re-read the
   * actor's team so the rest of the request (and the response) sees it.
   */
  async refreshActorTeam(actor: AuthenticatedUser): Promise<void> {
    if (actor.access && !actor.access.orgWide) actor.access.teamUserIds = await this.hierarchy.subtreeIds(actor.userId);
  }

  viewer(actor: AuthenticatedUser) {
    return {
      userId: actor.userId,
      designationCode: actor.access?.designationCode ?? null,
      designationName: actor.access?.designationName ?? null,
      level: actor.access?.level ?? null,
      isSystemAdmin: actor.access?.isSystemAdmin ?? false,
      orgWide: isOrgWide(actor),
      permissions: actor.access?.permissions ?? [],
      seesWholeTree: this.seesWholeTree(actor),
    };
  }

  /** What the actor may do on this person (drives the buttons and + boxes in the web app). */
  private actionsOn(actor: AuthenticatedUser, p: { id: string; isSystemAdmin?: boolean }) {
    const inTeam = isInActorTeam(actor, p.id);
    const below = isBelowActor(actor, p.id) || (!!actor.access?.isSystemAdmin && p.id !== actor.userId);
    return {
      canAddUnder: inTeam && hasPermission(actor, 'users.manage'),
      canEdit: below && hasPermission(actor, 'users.manage'),
      canMove: below && hasPermission(actor, 'users.move'),
      canChangeDesignation: below && hasPermission(actor, 'users.manage'),
    };
  }

  private assertPermission(actor: AuthenticatedUser, permission: Parameters<typeof hasPermission>[1], what: string) {
    if (!hasPermission(actor, permission)) throw new ForbiddenException(`Your designation does not allow you to ${what}`);
  }

  /** Only designations below your own — a system admin may give any. */
  assertCanGiveDesignation(actor: AuthenticatedUser, designation: { level: number; name: string }) {
    if (actor.access?.isSystemAdmin || actor.role === UserRole.SUPER_ADMIN) return;
    const level = actor.access?.level;
    if (!level || designation.level <= level) {
      throw new ForbiddenException(`You can only give designations below your own (not ${designation.name})`);
    }
  }

  private assertReportsTo(designation: { level: number; name: string } | null, manager: { designation: { level: number; name: string } | null; firstName: string; lastName: string }) {
    if (designation && manager.designation && manager.designation.level >= designation.level) {
      throw new BadRequestException(`A ${designation.name} must report to someone more senior than a ${manager.designation.name}`);
    }
  }

  private async validateManager(actor: AuthenticatedUser, designation: DesignationRow, managerId: string | null) {
    if (designation.code === 'MD') {
      if (managerId) throw new BadRequestException('A Managing Director does not report to anyone');
      return null;
    }
    if (!managerId) throw new BadRequestException('Choose who they report to');
    const manager = await this.loadActiveInTeam(actor, managerId, 'The person they report to');
    this.assertReportsTo(designation, manager);
    return manager;
  }

  private async validateTerritory(
    organizationId: string,
    designation: DesignationRow,
    manager: { regionId: string | null; segmentId: string | null } | null,
    regionId?: string | null,
    segmentId?: string | null,
  ): Promise<{ regionId: string | null; segmentId: string | null }> {
    if (designation.territory === DesignationTerritory.REGION) {
      if (regionId) await this.loadRegion(organizationId, regionId);
      return { regionId: regionId ?? null, segmentId: null };
    }
    if (designation.territory === DesignationTerritory.SEGMENT) {
      if (!segmentId) return { regionId: manager?.regionId ?? null, segmentId: null };
      const segment = await this.loadSegment(organizationId, segmentId);
      if (manager?.regionId && segment.regionId !== manager.regionId) {
        throw new BadRequestException('That segment is in a different region from the person they report to');
      }
      return { regionId: segment.regionId, segmentId: segment.id };
    }
    return { regionId: manager?.regionId ?? null, segmentId: manager?.segmentId ?? null };
  }

  private async loadDesignation(organizationId: string, id: string, db: Db = this.prisma): Promise<DesignationRow> {
    const designation = await db.designation.findFirst({ where: { id, organizationId }, select: DESIGNATION_SELECT });
    if (!designation) throw new BadRequestException('Unknown designation');
    return designation;
  }

  private async loadRegion(organizationId: string, id: string) {
    const region = await this.prisma.region.findFirst({ where: { id, organizationId, isActive: true } });
    if (!region) throw new BadRequestException('Unknown or inactive region');
    return region;
  }

  private async loadSegment(organizationId: string, id: string) {
    const segment = await this.prisma.segment.findFirst({ where: { id, organizationId, isActive: true } });
    if (!segment) throw new BadRequestException('Unknown or inactive segment');
    return segment;
  }

  /** An active person the actor can attach others to: themself or anyone in their team. */
  private async loadActiveInTeam(actor: AuthenticatedUser, id: string, label: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, organizationId: actor.organizationId, isActive: true, isDeleted: false, role: { not: UserRole.SUPER_ADMIN } },
      select: { id: true, firstName: true, lastName: true, regionId: true, segmentId: true, designation: { select: { level: true, name: true } } },
    });
    if (!user) throw new BadRequestException(`${label} is not an active member of your organization`);
    if (!isInActorTeam(actor, user.id)) throw new ForbiddenException(`${label} must be you or someone in your team`);
    return user;
  }

  private async loadVisible(actor: AuthenticatedUser, id: string): Promise<PersonRow> {
    const person = await this.prisma.user.findFirst({
      where: { id, organizationId: actor.organizationId, isDeleted: false, role: { not: UserRole.SUPER_ADMIN } },
      select: PERSON_SELECT,
    });
    if (!person || (!this.seesWholeTree(actor) && !isInActorTeam(actor, id))) throw new NotFoundException('Person not found');
    return person;
  }

  /** Someone strictly below the actor (a system admin may manage anyone but themself). */
  private async loadManageable(actor: AuthenticatedUser, id: string): Promise<PersonRow> {
    if (id === actor.userId) throw new ForbiddenException('You cannot make this change to your own account');
    const person = await this.loadVisible(actor, id);
    if (!actor.access?.isSystemAdmin && !isBelowActor(actor, id)) {
      throw new ForbiddenException('You can only manage people in your own team');
    }
    if (actor.access?.level && person.designation && person.designation.level <= actor.access.level && !actor.access.isSystemAdmin) {
      throw new ForbiddenException('You can only manage people below your own designation');
    }
    return person;
  }

  private async assertEmployeeCodeFree(organizationId: string, employeeCode: string, exceptId?: string) {
    const taken = await this.prisma.user.findFirst({ where: { organizationId, employeeCode, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } });
    if (taken) throw new ConflictException('That employee code is already in use');
  }

  private async assertProjects(organizationId: string, ids: string[]) {
    const count = await this.prisma.project.count({ where: { id: { in: ids }, organizationId } });
    if (count !== new Set(ids).size) throw new BadRequestException('projectIds must only reference projects in your organization');
  }

  async actorLabel(actor: AuthenticatedUser): Promise<string> {
    const me = await this.prisma.user.findUnique({ where: { id: actor.userId }, select: { firstName: true, lastName: true } });
    const name = me ? fullName(me) : actor.email;
    if (actor.access?.isSystemAdmin && actor.access.designationCode !== 'MD') return `${name} (system admin)`;
    return actor.access?.designationName ? `${name} (${actor.access.designationName})` : name;
  }

  private toPerson(p: PersonRow) {
    return {
      id: p.id,
      firstName: p.firstName,
      lastName: p.lastName,
      fullName: fullName(p),
      email: p.email,
      phone: p.phone,
      employeeCode: p.employeeCode,
      photoUrl: p.photoUrl,
      isActive: p.isActive,
      isVerified: p.isVerified,
      isSystemAdmin: p.isSystemAdmin,
      managerId: p.managerId,
      dateOfJoining: p.dateOfJoining,
      createdAt: p.createdAt,
      designation: p.designation,
      region: p.region,
      segment: p.segment ? { id: p.segment.id, name: p.segment.name } : null,
      addedBy: p.createdBy
        ? { id: p.createdBy.id, name: fullName(p.createdBy), designationName: p.createdBy.designation?.name ?? null }
        : null,
    };
  }

  private verifyUrl(token: string): string {
    const origins = this.config
      .getOrThrow<string>('CORS_ORIGINS')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
    const frontendUrl = origins[origins.length - 1];
    if (!frontendUrl) throw new InternalServerErrorException('CORS_ORIGINS is not configured');
    return `${frontendUrl.replace(/\/$/, '')}/verify-email?token=${token}`;
  }

  private async sendInvite(organizationId: string, user: { id: string; email: string; firstName: string }, roleLabel: string, tempPassword: string) {
    const organization = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
    const token = await this.verification.issueToken(user.id, VerificationTokenType.USER_VERIFY);
    return this.mail.attempt(() =>
      this.mail.sendTeamMemberInvite({
        to: user.email,
        name: user.firstName,
        orgName: organization.name,
        roleLabel,
        tempPassword,
        verifyUrl: this.verifyUrl(token),
      }),
    );
  }
}
