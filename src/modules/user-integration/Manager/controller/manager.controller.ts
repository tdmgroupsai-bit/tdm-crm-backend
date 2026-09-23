import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { ManagerService } from '../services/manager.service';
import { CreateTeamMemberDto } from '../dto/create-team-member.dto';
import { UpdateTeamMemberDto } from '../dto/update-team-member.dto';
import { TeamMemberQueryDto } from '../dto/team-member-query.dto';
import { AssignToProjectDto } from '../dto/assign-to-project.dto';
import { AssignLeadToTeamMemberDto } from '../dto/assign-lead-to-team-member.dto';

// Managers create/manage their own AGENT, PRESALES, and POSTSALES team
// members. ADMIN/SUPER_ADMIN can also hit these endpoints (e.g. support,
// org setup) — the service layer still scopes queries/mutations to the
// acting user's own managerId relationship for MANAGER-role actors.
@ApiTags('manager')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('manager')
export class ManagerController {
  constructor(private readonly managerService: ManagerService) {}

  @Post('team-members')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Create a new AGENT/PRESALES/POSTSALES user under the acting manager' })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreateTeamMemberDto) {
    return this.managerService.createTeamMember(actor, dto);
  }

  @Get('team-members')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "List the manager's team, filterable by role/status/project" })
  findAll(@CurrentUser() actor: AuthenticatedUser, @Query() query: TeamMemberQueryDto) {
    return this.managerService.findTeamMembers(actor, query);
  }

  @Get('team-members/:id')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Fetch a single team member' })
  findOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.managerService.findOneTeamMember(actor, id);
  }

  @Patch('team-members/:id')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Update a team member (name / active status)' })
  update(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateTeamMemberDto,
  ) {
    return this.managerService.updateTeamMember(actor, id, dto);
  }

  @Post('team-members/:id/resend-verification')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Resend a team member's verification email with a fresh 24-hour link" })
  resendVerification(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.managerService.resendVerification(actor, id);
  }

  @Post('team-members/:id/projects')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Categorize a team member under a project created by an admin' })
  assignToProject(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: AssignToProjectDto,
  ) {
    return this.managerService.assignToProject(actor, id, dto.projectId);
  }

  @Patch('leads/:leadId/assign')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Assign a lead to one of the manager's own team members" })
  assignLead(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('leadId') leadId: string,
    @Body() dto: AssignLeadToTeamMemberDto,
  ) {
    return this.managerService.assignLeadToTeamMember(actor, leadId, dto.userId);
  }
}
