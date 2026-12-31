import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { LeaveStatus } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { LeaveService } from '../services/leave.service';
import { ApplyLeaveDto } from '../dto/apply-leave.dto';
import { ReviewLeaveDto } from '../dto/review-leave.dto';

@ApiTags('leave')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('leave')
export class LeaveController {
  constructor(private readonly leaveService: LeaveService) {}

  @Post('apply')
  @ApiOperation({ summary: 'Apply for leave for a date range, pending approval by the manager (or next active senior)' })
  apply(@CurrentUser() actor: AuthenticatedUser, @Body() dto: ApplyLeaveDto) {
    return this.leaveService.apply(actor, dto);
  }

  @Get('me')
  @ApiOperation({ summary: "Caller's own leave request history" })
  getMine(@CurrentUser() actor: AuthenticatedUser) {
    return this.leaveService.getMine(actor);
  }

  @Get('team/pending')
  @ApiOperation({
    summary: 'Pending leave requests from everyone below the caller, with the routed approver and whether the caller can decide each',
  })
  getTeamPending(@CurrentUser() actor: AuthenticatedUser) {
    return this.leaveService.getTeamPending(actor);
  }

  @Get('org')
  @RequirePermission('scope.org')
  @ApiQuery({ name: 'status', required: false, enum: LeaveStatus })
  @ApiOperation({ summary: 'All leave requests org-wide, optionally filtered by status (MD / system admin)' })
  getOrg(@CurrentUser() actor: AuthenticatedUser, @Query('status') status?: LeaveStatus) {
    return this.leaveService.getOrgLeaveRequests(actor, status);
  }

  @Patch(':id/approve')
  @ApiOperation({
    summary:
      "Approve a leave request (applicant's manager, the next active senior if the manager is unavailable, or MD/system admin); backfills attendance as On-Leave",
  })
  approve(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: ReviewLeaveDto) {
    return this.leaveService.approve(actor, id, dto);
  }

  @Patch(':id/reject')
  @ApiOperation({ summary: 'Reject a leave request' })
  reject(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: ReviewLeaveDto) {
    return this.leaveService.reject(actor, id, dto);
  }
}
