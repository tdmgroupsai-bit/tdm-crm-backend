import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  ApprovalDecision,
  ApprovalStatus,
  ApprovalType,
  AttendanceStatus,
  LeadStatus,
  NotificationType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { AccessService } from '../../../common/access/access.service';
import { HierarchyService, ResolvedSenior } from '../../../common/access/hierarchy.service';
import { hasPermission, isBelowActor, isInActorTeam, isOrgWide } from '../../../common/access/access.util';
import { TAKEOVER_FROM_CODES } from '../../../common/access/designations';
import { LeadsService } from '../../lead-ingestion/services/leads.service';
import { PeopleService } from './people.service';
import { TeamNotifierService } from './team-notifier.service';

const REQUEST_INCLUDE = {
  requestedBy: { select: { id: true, firstName: true, lastName: true, designation: { select: { code: true, name: true } } } },
  subjectUser: { select: { id: true, firstName: true, lastName: true, designation: { select: { code: true, name: true, level: true } } } },
  toDesignation: { select: { id: true, code: true, name: true, level: true } },
  lead: { select: { id: true, leadNumber: true, fullName: true, status: true, assignedToId: true } },
  steps: {
    orderBy: { stepNo: 'asc' },
    include: { approver: { select: { id: true, firstName: true, lastName: true, designation: { select: { name: true } } } } },
  },
} satisfies Prisma.ApprovalRequestInclude;

type RequestRow = Prisma.ApprovalRequestGetPayload<{ include: typeof REQUEST_INCLUDE }>;
type StepPlan = {
  stepNo: number;
  approverId: string | null;
  approverDesignations: string[];
  routedBecauseMissing: string | null;
};

const fullName = (p: { firstName: string; lastName: string }) => `${p.firstName} ${p.lastName}`.trim();
const DAY = 24 * 60 * 60 * 1000;

@Injectable()
export class ApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchy: HierarchyService,
    private readonly access: AccessService,
    private readonly people: PeopleService,
    private readonly notifier: TeamNotifierService,
    private readonly leads: LeadsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Raising requests
  // ---------------------------------------------------------------------------

  /**
   * A promotion or demotion. The RSH of the person's region approves first,
   * then a Director or the MD. Applies at once when the MD or a system admin
   * raises it, and skips any step the requester could decide themself.
   */
  async requestDesignationChange(
    actor: AuthenticatedUser,
    dto: { subjectUserId: string; toDesignationId: string; newManagerId?: string; reason?: string },
  ) {
    if (!hasPermission(actor, 'users.manage')) throw new ForbiddenException('Your designation does not allow you to change designations');
    if (dto.subjectUserId === actor.userId) throw new ForbiddenException('You cannot change your own designation');
    if (!actor.access?.isSystemAdmin && !isBelowActor(actor, dto.subjectUserId)) {
      throw new ForbiddenException('You can only change the designation of people in your own team');
    }
    const { subject, to } = await this.people.checkDesignationChange(actor.organizationId, dto.subjectUserId, dto.toDesignationId, dto.newManagerId);
    if (subject.designation && actor.access?.level && subject.designation.level <= actor.access.level && !actor.access.isSystemAdmin) {
      throw new ForbiddenException('You can only change the designation of people below you');
    }
    this.people.assertCanGiveDesignation(actor, to);
    await this.assertNoPending({ type: ApprovalType.DESIGNATION_CHANGE, subjectUserId: subject.id });

    const reportSnapshot = await this.performanceSnapshot(subject.id);
    const payload = {
      fromDesignation: subject.designation ? { code: subject.designation.code, name: subject.designation.name } : null,
      newManagerId: dto.newManagerId ?? null,
    };

    const plan = isOrgWide(actor) ? [] : await this.planDesignationSteps(actor, subject.id);
    const open = plan.filter((s) => !this.planSkipped(actor, s, subject.id));

    if (open.length === 0) {
      // MD / system admin, or a requester who holds every approving seat.
      const request = await this.prisma.$transaction(async (tx) => {
        const created = await tx.approvalRequest.create({
          data: {
            organizationId: actor.organizationId,
            type: ApprovalType.DESIGNATION_CHANGE,
            status: ApprovalStatus.APPROVED,
            requestedById: actor.userId,
            subjectUserId: subject.id,
            toDesignationId: to.id,
            reason: dto.reason,
            payload,
            reportSnapshot,
            decidedAt: new Date(),
            currentStep: 0,
          },
        });
        await this.people.applyDesignationChange(actor, subject.id, to.id, dto.newManagerId, created.id, tx);
        return created;
      });
      this.access.invalidateOrganization(actor.organizationId);
      await this.people.refreshActorTeam(actor);
      await this.announceDesignationChange(actor, subject, to.name);
      return this.detail(actor, request.id);
    }

    const request = await this.prisma.approvalRequest.create({
      data: {
        organizationId: actor.organizationId,
        type: ApprovalType.DESIGNATION_CHANGE,
        requestedById: actor.userId,
        subjectUserId: subject.id,
        toDesignationId: to.id,
        reason: dto.reason,
        payload,
        reportSnapshot,
        currentStep: open[0].stepNo,
        steps: { create: plan.map((s) => this.stepCreate(actor, s, subject.id)) },
      },
    });
    await this.notifyApprover(
      actor.organizationId,
      open[0],
      `${await this.people.actorLabel(actor)} asks to make ${fullName(subject)} a ${to.name} (now ${subject.designation?.name ?? 'no designation'}).`,
    );
    return this.detail(actor, request.id);
  }

  /** An SRM/RM asks to take a lead held by an SE/SSE in their team. The RSH approves. */
  async requestLeadTakeover(actor: AuthenticatedUser, dto: { leadId: string; reason?: string }) {
    if (!hasPermission(actor, 'leads.takeover')) throw new ForbiddenException('Your designation cannot take over leads');
    const lead = await this.prisma.lead.findFirst({
      where: { id: dto.leadId, organizationId: actor.organizationId },
      select: {
        id: true,
        leadNumber: true,
        fullName: true,
        status: true,
        assignedToId: true,
        assignedTo: { select: { id: true, firstName: true, lastName: true, designation: { select: { code: true, name: true } } } },
      },
    });
    if (!lead) throw new NotFoundException('Lead not found');
    if (!lead.assignedTo || !isBelowActor(actor, lead.assignedTo.id)) {
      throw new ForbiddenException('You can only take over leads held by someone in your own team');
    }
    if (!lead.assignedTo.designation || !TAKEOVER_FROM_CODES.includes(lead.assignedTo.designation.code)) {
      throw new BadRequestException('Only leads held by a Sales Executive or Senior Sales Executive can be taken over');
    }
    if (lead.status === LeadStatus.CONVERTED || lead.status === LeadStatus.LOST) {
      throw new BadRequestException('This lead is already closed');
    }
    await this.assertNoPending({ type: ApprovalType.LEAD_TAKEOVER, leadId: lead.id });

    const step = await this.planStep(actor.organizationId, actor.userId, 1, 'RSH', ['RSH']);
    const request = await this.prisma.approvalRequest.create({
      data: {
        organizationId: actor.organizationId,
        type: ApprovalType.LEAD_TAKEOVER,
        requestedById: actor.userId,
        subjectUserId: lead.assignedTo.id,
        leadId: lead.id,
        reason: dto.reason,
        payload: { leadNumber: lead.leadNumber, leadName: lead.fullName, fromUserId: lead.assignedTo.id },
        currentStep: 1,
        steps: { create: [this.stepCreate(actor, step, actor.userId)] },
      },
    });
    await this.notifyApprover(
      actor.organizationId,
      step,
      `${await this.people.actorLabel(actor)} asks to take over lead ${lead.fullName} from ${fullName(lead.assignedTo)}${dto.reason ? `: "${dto.reason}"` : '.'}`,
      lead.id,
    );
    return this.detail(actor, request.id);
  }

  // ---------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------

  async list(actor: AuthenticatedUser, box: 'inbox' | 'mine' | 'all') {
    if (box === 'mine') {
      const rows = await this.prisma.approvalRequest.findMany({
        where: { organizationId: actor.organizationId, OR: [{ requestedById: actor.userId }, { subjectUserId: actor.userId }] },
        include: REQUEST_INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: 100,
      });
      return rows.map((r) => this.present(actor, r));
    }
    if (box === 'all') {
      const rows = await this.prisma.approvalRequest.findMany({
        where: {
          organizationId: actor.organizationId,
          ...(isOrgWide(actor) ? {} : { subjectUserId: { in: actor.access?.teamUserIds ?? [actor.userId] } }),
        },
        include: REQUEST_INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      return rows.map((r) => this.present(actor, r));
    }
    const pending = await this.prisma.approvalRequest.findMany({
      where: { organizationId: actor.organizationId, status: ApprovalStatus.PENDING },
      include: REQUEST_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return pending.filter((r) => this.canDecide(actor, r)).map((r) => this.present(actor, r));
  }

  /** How many requests are waiting for the actor — for the nav badge. */
  async inboxCount(actor: AuthenticatedUser): Promise<number> {
    return (await this.list(actor, 'inbox')).length;
  }

  async detail(actor: AuthenticatedUser, id: string) {
    const request = await this.load(actor, id);
    const visible =
      isOrgWide(actor) ||
      request.requestedById === actor.userId ||
      request.subjectUserId === actor.userId ||
      this.canDecide(actor, request) ||
      (request.subjectUserId && isInActorTeam(actor, request.subjectUserId));
    if (!visible) throw new NotFoundException('Request not found');
    return this.present(actor, request);
  }

  // ---------------------------------------------------------------------------
  // Deciding
  // ---------------------------------------------------------------------------

  async decide(actor: AuthenticatedUser, id: string, decision: ApprovalDecision, comment?: string) {
    const request = await this.load(actor, id);
    if (request.status !== ApprovalStatus.PENDING) throw new ConflictException('This request has already been decided');
    if (!this.canDecide(actor, request)) throw new ForbiddenException('This request is not waiting for your decision');
    const step = request.steps.find((s) => s.stepNo === request.currentStep)!;
    const now = new Date();

    if (decision === ApprovalDecision.REJECTED) {
      await this.prisma.$transaction([
        this.prisma.approvalStep.update({ where: { id: step.id }, data: { decision, decidedById: actor.userId, comment, decidedAt: now } }),
        this.prisma.approvalRequest.update({ where: { id }, data: { status: ApprovalStatus.REJECTED, decidedAt: now } }),
      ]);
      await this.notifier.notifyUsers(
        [request.requestedById, request.type === ApprovalType.DESIGNATION_CHANGE ? request.subjectUserId : null],
        {
          organizationId: actor.organizationId,
          type: NotificationType.APPROVAL_DECIDED,
          title: 'Request rejected',
          message: `${this.describe(request)} was rejected by ${await this.people.actorLabel(actor)}${comment ? `: "${comment}"` : '.'}`,
          leadId: request.leadId ?? undefined,
        },
        actor.userId,
      );
      return this.detail(actor, id);
    }

    // Approve this step, and any later step the same person may also decide.
    const later = request.steps.filter((s) => s.stepNo > step.stepNo && !s.decision);
    const alsoMine: RequestRow['steps'] = [];
    for (const s of later) {
      if (this.canDecideStep(actor, request, s)) alsoMine.push(s);
      else break;
    }
    const next = later.find((s) => !alsoMine.includes(s));

    await this.prisma.$transaction(async (tx) => {
      for (const s of [step, ...alsoMine]) {
        await tx.approvalStep.update({
          where: { id: s.id },
          data: { decision: ApprovalDecision.APPROVED, decidedById: actor.userId, comment: s === step ? comment : 'Approved together with the previous step', decidedAt: now },
        });
      }
      if (next) {
        await tx.approvalRequest.update({ where: { id }, data: { currentStep: next.stepNo } });
      } else if (request.type === ApprovalType.DESIGNATION_CHANGE) {
        const payload = (request.payload ?? {}) as { newManagerId?: string | null };
        await this.people.applyDesignationChange(actor, request.subjectUserId!, request.toDesignationId!, payload.newManagerId ?? undefined, request.id, tx);
        await tx.approvalRequest.update({ where: { id }, data: { status: ApprovalStatus.APPROVED, decidedAt: now } });
      } else {
        await tx.approvalRequest.update({ where: { id }, data: { status: ApprovalStatus.APPROVED, decidedAt: now } });
      }
    });

    if (next) {
      await this.notifyApprover(
        actor.organizationId,
        { stepNo: next.stepNo, approverId: next.approverId, approverDesignations: next.approverDesignations, routedBecauseMissing: next.routedBecauseMissing },
        `${this.describe(request)} was approved by ${await this.people.actorLabel(actor)} and now needs your decision.`,
        request.leadId ?? undefined,
      );
      return this.detail(actor, id);
    }

    if (request.type === ApprovalType.LEAD_TAKEOVER) {
      await this.completeTakeover(actor, request);
    } else {
      this.access.invalidateOrganization(actor.organizationId);
      await this.people.refreshActorTeam(actor);
      await this.announceDesignationChange(actor, request.subjectUser!, request.toDesignation!.name);
    }
    await this.notifier.notifyUsers(
      [request.requestedById],
      {
        organizationId: actor.organizationId,
        type: NotificationType.APPROVAL_DECIDED,
        title: 'Request approved',
        message: `${this.describe(request)} was approved by ${await this.people.actorLabel(actor)}.`,
        leadId: request.leadId ?? undefined,
      },
      actor.userId,
    );
    return this.detail(actor, id);
  }

  async cancel(actor: AuthenticatedUser, id: string) {
    const request = await this.load(actor, id);
    if (request.requestedById !== actor.userId) throw new ForbiddenException('Only whoever raised a request can withdraw it');
    if (request.status !== ApprovalStatus.PENDING) throw new ConflictException('This request has already been decided');
    await this.prisma.approvalRequest.update({ where: { id }, data: { status: ApprovalStatus.CANCELLED, decidedAt: new Date() } });
    return this.detail(actor, id);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async completeTakeover(actor: AuthenticatedUser, request: RequestRow) {
    const lead = await this.prisma.lead.findUnique({ where: { id: request.leadId! }, select: { assignedToId: true } });
    const payload = (request.payload ?? {}) as { fromUserId?: string };
    if (!lead || lead.assignedToId !== payload.fromUserId) {
      // The lead moved while the request waited — record the approval, change nothing.
      return;
    }
    await this.leads.assign(actor, request.leadId!, request.requestedById);
  }

  private async announceDesignationChange(
    actor: AuthenticatedUser,
    subject: { id: string; firstName: string; lastName: string },
    toName: string,
  ) {
    const message = `${fullName(subject)} is now a ${toName} (changed by ${await this.people.actorLabel(actor)}).`;
    const notice = { organizationId: actor.organizationId, type: NotificationType.TEAM_CHANGED, title: 'Designation changed', message };
    await this.notifier.notifyUsers([subject.id], notice, actor.userId);
    await this.notifier.notifyChain(subject.id, notice, actor.userId);
    await this.notifier.notifyMdOfSystemAdminChange(actor, message);
  }

  /** Step 1: the subject's RSH (or the next senior present). Step 2: a Director above them, or the MD. */
  private async planDesignationSteps(actor: AuthenticatedUser, subjectId: string): Promise<StepPlan[]> {
    return [
      await this.planStep(actor.organizationId, subjectId, 1, 'RSH', ['RSH']),
      await this.planStep(actor.organizationId, subjectId, 2, 'DIRECTOR', ['DIRECTOR', 'MD']),
    ];
  }

  private async planStep(organizationId: string, chainOf: string, stepNo: number, code: string, deciders: string[]): Promise<StepPlan> {
    let resolved: ResolvedSenior | null = await this.hierarchy.resolveSenior(organizationId, chainOf, code);
    if (!resolved) {
      // Nobody suitable above them in the tree at all: the MD decides.
      const md = (await this.notifier.mdIds(organizationId))[0] ?? null;
      return { stepNo, approverId: md, approverDesignations: [...new Set([...deciders, 'MD'])], routedBecauseMissing: code };
    }
    const deciderCodes = resolved.isFallback && resolved.user.designationCode ? [...deciders, resolved.user.designationCode] : deciders;
    return {
      stepNo,
      approverId: resolved.user.id,
      approverDesignations: [...new Set(deciderCodes)],
      routedBecauseMissing: resolved.missingDesignation,
    };
  }

  /** A step the requester could decide themself is recorded as already approved by them. */
  private planSkipped(actor: AuthenticatedUser, step: StepPlan, chainOf: string): boolean {
    if (step.approverId === actor.userId) return true;
    const code = actor.access?.designationCode;
    if (!code || !step.approverDesignations.includes(code)) return false;
    return code === 'MD' || isBelowActor(actor, chainOf);
  }

  private stepCreate(actor: AuthenticatedUser, step: StepPlan, chainOf: string): Prisma.ApprovalStepCreateWithoutRequestInput {
    const skipped = this.planSkipped(actor, step, chainOf);
    return {
      stepNo: step.stepNo,
      approver: step.approverId ? { connect: { id: step.approverId } } : undefined,
      approverDesignations: step.approverDesignations,
      routedBecauseMissing: step.routedBecauseMissing,
      ...(skipped
        ? { decision: ApprovalDecision.APPROVED, decidedById: actor.userId, decidedAt: new Date(), comment: 'Raised by an approver' }
        : {}),
    };
  }

  private canDecide(actor: AuthenticatedUser, request: RequestRow): boolean {
    if (request.status !== ApprovalStatus.PENDING) return false;
    const step = request.steps.find((s) => s.stepNo === request.currentStep);
    return !!step && !step.decision && this.canDecideStep(actor, request, step);
  }

  private canDecideStep(actor: AuthenticatedUser, request: RequestRow, step: RequestRow['steps'][number]): boolean {
    if (request.requestedById === actor.userId && !actor.access?.isSystemAdmin) return false;
    if (actor.access?.isSystemAdmin) return true;
    if (step.approverId === actor.userId) return true;
    const code = actor.access?.designationCode;
    if (!code || !step.approverDesignations.includes(code)) return false;
    if (code === 'MD') return true;
    // A Director (or RSH) other than the one it was sent to may decide for someone in their own team.
    const chainOf = request.type === ApprovalType.LEAD_TAKEOVER ? request.requestedById : request.subjectUserId;
    return !!chainOf && isBelowActor(actor, chainOf);
  }

  private async notifyApprover(organizationId: string, step: StepPlan, message: string, leadId?: string) {
    if (!step.approverId) return;
    const missingNote = step.routedBecauseMissing
      ? ` (No ${await this.designationName(organizationId, step.routedBecauseMissing)} is present above them, so this is sent to you directly.)`
      : '';
    await this.notifier.notifyUsers([step.approverId], {
      organizationId,
      type: NotificationType.APPROVAL_REQUESTED,
      title: 'Approval needed',
      message: `${message}${missingNote}`,
      leadId,
    });
  }

  private async designationName(organizationId: string, code: string): Promise<string> {
    const d = await this.prisma.designation.findUnique({ where: { organizationId_code: { organizationId, code } }, select: { name: true } });
    return d?.name ?? code;
  }

  private async assertNoPending(where: Prisma.ApprovalRequestWhereInput) {
    const pending = await this.prisma.approvalRequest.findFirst({ where: { ...where, status: ApprovalStatus.PENDING }, select: { id: true } });
    if (pending) throw new ConflictException('There is already a pending request for this');
  }

  private async load(actor: AuthenticatedUser, id: string): Promise<RequestRow> {
    const request = await this.prisma.approvalRequest.findFirst({ where: { id, organizationId: actor.organizationId }, include: REQUEST_INCLUDE });
    if (!request) throw new NotFoundException('Request not found');
    return request;
  }

  private describe(request: RequestRow): string {
    if (request.type === ApprovalType.LEAD_TAKEOVER) {
      return `${fullName(request.requestedBy)}'s request to take over lead ${request.lead?.fullName ?? ''}`.trim();
    }
    return `Making ${request.subjectUser ? fullName(request.subjectUser) : 'someone'} a ${request.toDesignation?.name ?? 'new designation'}`;
  }

  private present(actor: AuthenticatedUser, r: RequestRow) {
    return {
      id: r.id,
      type: r.type,
      status: r.status,
      reason: r.reason,
      createdAt: r.createdAt,
      decidedAt: r.decidedAt,
      currentStep: r.currentStep,
      summary: this.describe(r),
      requestedBy: { id: r.requestedBy.id, name: fullName(r.requestedBy), designationName: r.requestedBy.designation?.name ?? null },
      subject: r.subjectUser
        ? { id: r.subjectUser.id, name: fullName(r.subjectUser), designationName: r.subjectUser.designation?.name ?? null }
        : null,
      toDesignation: r.toDesignation,
      lead: r.lead ? { id: r.lead.id, leadNumber: r.lead.leadNumber, fullName: r.lead.fullName, status: r.lead.status } : null,
      payload: r.payload,
      reportSnapshot: r.reportSnapshot,
      steps: r.steps.map((s) => ({
        stepNo: s.stepNo,
        approver: s.approver ? { id: s.approver.id, name: fullName(s.approver), designationName: s.approver.designation?.name ?? null } : null,
        approverDesignations: s.approverDesignations,
        routedBecauseMissing: s.routedBecauseMissing,
        decision: s.decision,
        decidedById: s.decidedById,
        comment: s.comment,
        decidedAt: s.decidedAt,
      })),
      canDecide: this.canDecide(actor, r),
      canCancel: r.status === ApprovalStatus.PENDING && r.requestedById === actor.userId,
    };
  }

  /** The person's recent results, attached to a designation-change request for the approvers. */
  private async performanceSnapshot(userId: string) {
    const now = new Date();
    const since90 = new Date(now.getTime() - 90 * DAY);
    const since30 = new Date(now.getTime() - 30 * DAY);
    const [assigned, converted, lost, open, attendance] = await Promise.all([
      this.prisma.lead.count({ where: { assignedToId: userId, assignedAt: { gte: since90 } } }),
      this.prisma.lead.aggregate({
        where: { OR: [{ convertedById: userId }, { convertedById: null, assignedToId: userId }], status: LeadStatus.CONVERTED, convertedAt: { gte: since90 } },
        _count: { _all: true },
        _sum: { bookingValue: true },
      }),
      this.prisma.lead.count({ where: { assignedToId: userId, status: LeadStatus.LOST, updatedAt: { gte: since90 } } }),
      this.prisma.lead.count({ where: { assignedToId: userId, status: { in: [LeadStatus.NEW, LeadStatus.ASSIGNED, LeadStatus.IN_PROGRESS] } } }),
      this.prisma.attendance.groupBy({ by: ['status'], where: { userId, date: { gte: since30 } }, _count: { _all: true } }),
    ]);
    const days = (s: AttendanceStatus) => attendance.find((a) => a.status === s)?._count._all ?? 0;
    return {
      generatedAt: now.toISOString(),
      last90Days: {
        leadsAssigned: assigned,
        conversions: converted._count._all,
        bookingValue: Number(converted._sum.bookingValue ?? 0),
        lost,
        conversionRate: assigned > 0 ? Math.round((converted._count._all / assigned) * 1000) / 10 : null,
      },
      openLeadsNow: open,
      attendanceLast30Days: {
        present: days(AttendanceStatus.PRESENT),
        halfDay: days(AttendanceStatus.HALF_DAY),
        onSiteVisit: days(AttendanceStatus.ON_SITE_VISIT),
        onLeave: days(AttendanceStatus.ON_LEAVE),
        absent: days(AttendanceStatus.ABSENT),
      },
    };
  }
}
