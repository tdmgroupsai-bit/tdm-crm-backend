import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { ApprovalsService } from '../services/approvals.service';
import { ApprovalListQueryDto, DecideApprovalDto, LeadTakeoverRequestDto } from '../dto/approvals.dto';

@ApiTags('approvals')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @ApiOperation({ summary: 'inbox = waiting for my decision; mine = raised by or about me; all = everything in my scope' })
  list(@CurrentUser() actor: AuthenticatedUser, @Query() query: ApprovalListQueryDto) {
    return this.approvals.list(actor, query.box ?? 'inbox');
  }

  @Get('inbox-count')
  async inboxCount(@CurrentUser() actor: AuthenticatedUser) {
    return { count: await this.approvals.inboxCount(actor) };
  }

  @Post('lead-takeover')
  @RequirePermission('leads.takeover')
  @ApiOperation({ summary: 'An SRM/RM asks to take a lead from an SE/SSE in their team (the RSH approves)' })
  requestTakeover(@CurrentUser() actor: AuthenticatedUser, @Body() dto: LeadTakeoverRequestDto) {
    return this.approvals.requestLeadTakeover(actor, dto);
  }

  @Get(':id')
  detail(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.approvals.detail(actor, id);
  }

  @Post(':id/decide')
  decide(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecideApprovalDto) {
    return this.approvals.decide(actor, id, dto.decision, dto.comment);
  }

  @Post(':id/cancel')
  cancel(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.approvals.cancel(actor, id);
  }
}
