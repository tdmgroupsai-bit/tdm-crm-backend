import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { PeopleService } from '../services/people.service';
import { ApprovalsService } from '../services/approvals.service';
import { CreatePersonDto, DeactivatePersonDto, MovePersonDto, UpdatePersonDto } from '../dto/people.dto';
import { DesignationChangeRequestDto } from '../dto/approvals.dto';

@ApiTags('people')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('people')
export class PeopleController {
  constructor(
    private readonly people: PeopleService,
    private readonly approvals: ApprovalsService,
  ) {}

  @Get('me')
  @ApiOperation({ summary: 'The signed-in person: designation, permissions, team scope and any level they cover for' })
  me(@CurrentUser() actor: AuthenticatedUser) {
    return this.people.me(actor);
  }

  @Get('directory')
  @ApiOperation({ summary: 'Everyone active in the organization (names, designation, region/segment) — e.g. to pick a collaborator' })
  directory(@CurrentUser() actor: AuthenticatedUser) {
    return this.people.directory(actor);
  }

  @Get('assignable')
  @ApiOperation({ summary: 'Who the caller may hand leads to: themself and their team (whole org for the MD / a system admin)' })
  assignable(@CurrentUser() actor: AuthenticatedUser) {
    return this.people.assignable(actor);
  }

  @Get('designations')
  @ApiOperation({ summary: "The organization's designations, most senior first" })
  designations(@CurrentUser() actor: AuthenticatedUser) {
    return this.people.designations(actor.organizationId);
  }

  @Get('org-chart')
  @RequirePermission('team.view')
  @ApiOperation({ summary: 'Everyone the caller may see (whole organization for MD/Directors, own branch otherwise), flat with managerId' })
  orgChart(@CurrentUser() actor: AuthenticatedUser) {
    return this.people.orgChart(actor);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One person: designation, chain of seniors, team, who added them, history' })
  detail(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.people.detail(actor, id);
  }

  @Post()
  @RequirePermission('users.manage')
  @ApiOperation({ summary: 'Add someone below you, reporting to you or someone in your team; every senior above them is notified' })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreatePersonDto) {
    return this.people.create(actor, dto);
  }

  @Patch(':id')
  @RequirePermission('users.manage')
  @ApiOperation({ summary: "Edit a team member's details, region/segment and projects" })
  update(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdatePersonDto) {
    return this.people.update(actor, id, dto);
  }

  @Post(':id/move')
  @RequirePermission('users.move')
  @ApiOperation({ summary: 'Move someone (and their team) to report to someone else, with their leads or leaving them round-robined in the old team' })
  move(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: MovePersonDto) {
    return this.people.move(actor, id, dto);
  }

  @Post(':id/deactivate')
  @RequirePermission('users.move')
  @ApiOperation({ summary: 'Deactivate someone: their open leads are reassigned and their team moves up' })
  deactivate(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DeactivatePersonDto) {
    return this.people.deactivate(actor, id, dto);
  }

  @Post(':id/reactivate')
  @RequirePermission('users.move')
  reactivate(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.people.reactivate(actor, id);
  }

  @Post(':id/resend-invite')
  @RequirePermission('users.manage')
  resendInvite(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.people.resendInvite(actor, id);
  }

  @Post(':id/designation-change')
  @RequirePermission('users.manage')
  @ApiOperation({ summary: 'Ask to change their designation — RSH approves, then a Director or the MD (applies at once for the MD / a system admin)' })
  requestDesignationChange(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DesignationChangeRequestDto,
  ) {
    return this.approvals.requestDesignationChange(actor, { subjectUserId: id, ...dto });
  }
}
