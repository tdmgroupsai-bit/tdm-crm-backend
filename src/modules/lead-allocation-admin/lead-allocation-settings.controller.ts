import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RequirePermission } from '../../common/access/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { LeadAllocationSettingsService } from './lead-allocation-settings.service';
import { UpdateLeadAllocationSettingsDto } from './dto/update-lead-allocation-settings.dto';
import { UpdateAutoAllocationDto } from './dto/update-auto-allocation.dto';
import { AssignProjectPresalesDto } from './dto/assign-project-presales.dto';

@ApiTags('lead-allocation-settings')
@Controller('lead-allocation')
@UseGuards(JwtAuthGuard)
export class LeadAllocationSettingsController {
  constructor(private readonly settingsService: LeadAllocationSettingsService) {}

  @Get('settings')
  @RequirePermission('settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Get the organization's current lead allocation mode and AutoPilot status" })
  getSettings(@CurrentUser() user: AuthenticatedUser) {
    return this.settingsService.getSettings(user.organizationId);
  }

  @Patch('settings')
  @RequirePermission('settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Switch between ORG_WIDE and PROJECT_WISE allocation' })
  updateSettings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateLeadAllocationSettingsDto,
  ) {
    return this.settingsService.updateSettings(user.organizationId, dto);
  }

  @Patch('autopilot')
  @RequirePermission('settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Toggle AutoPilot: when on (default), new leads are auto-assigned via round-robin; when off, they are left unassigned for manual assignment',
  })
  updateAutoAllocation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateAutoAllocationDto,
  ) {
    return this.settingsService.updateAutoAllocation(user.organizationId, dto);
  }

  @Patch('lost-lead-reallocation')
  @RequirePermission('settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      'Toggle lost-lead reallocation: when on, a lead is instantly reassigned to a different team member the moment it is marked LOST; when off (default), people who can reassign leads shuffle lost leads manually',
  })
  updateLostLeadReallocation(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateAutoAllocationDto,
  ) {
    return this.settingsService.updateLostLeadReallocation(user.organizationId, dto);
  }

  @Patch('platform-project-routing')
  @RequirePermission('settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary:
      "Toggle project-wise routing for portal/ad-platform leads: when on, a lead that names a project (its name or one of its keywords) rotates among that project's team; when off (default), platform leads rotate across everyone who receives leads",
  })
  updatePlatformProjectRouting(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateAutoAllocationDto,
  ) {
    return this.settingsService.updatePlatformProjectRouting(user.organizationId, dto);
  }

  @Post('projects/:projectId/presales')
  @RequirePermission('projects.manage', 'settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Add someone who receives leads to a project's team (for PROJECT_WISE allocation)" })
  assignProjectPresales(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Body() dto: AssignProjectPresalesDto,
  ) {
    return this.settingsService.assignProjectPresales(
      user.organizationId,
      projectId,
      dto,
      user.userId,
    );
  }

  @Get('projects/:projectId/presales')
  @RequirePermission('projects.manage', 'settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "List the people on a project's team who receive leads (added here)" })
  getProjectPresales(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
  ) {
    return this.settingsService.getProjectPresales(user.organizationId, projectId);
  }

  @Delete('projects/:projectId/presales/:presalesId')
  @RequirePermission('projects.manage', 'settings.manage')
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: "Remove someone from a project's team" })
  removeProjectPresales(
    @CurrentUser() user: AuthenticatedUser,
    @Param('projectId') projectId: string,
    @Param('presalesId') presalesId: string,
  ) {
    return this.settingsService.removeProjectPresales(
      user.organizationId,
      projectId,
      presalesId,
    );
  }
}