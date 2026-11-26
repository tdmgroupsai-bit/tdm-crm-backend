import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { AuthenticatedUser, CurrentUser } from '../../../common/decorators/current-user.decorator';
import { FollowUpLeadsService } from '../services/follow-up-leads.service';
import { WhatsAppBroadcastService } from '../services/whatsapp-broadcast.service';
import {
  BroadcastRecipientsQueryDto,
  CreateFollowUpBroadcastDto,
  ListBroadcastsQueryDto,
  SearchFollowUpLeadsDto,
} from '../dto/follow-ups.dto';

/**
 * The Follow-ups page: pick leads with filters, then send them an approved
 * WhatsApp template (optionally with the project brochure) in one go.
 * Admins work on every lead in the org, Managers on their own and their
 * team's, everyone else on the leads assigned to them.
 */
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.MANAGER, UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES)
@Controller('follow-ups')
export class FollowUpsController {
  constructor(
    private readonly followUpLeads: FollowUpLeadsService,
    private readonly broadcasts: WhatsAppBroadcastService,
  ) {}

  // POST so the filter set can be a JSON body rather than a long query string.
  @Post('leads/search')
  @HttpCode(200)
  searchLeads(@Body() dto: SearchFollowUpLeadsDto, @CurrentUser() user: AuthenticatedUser) {
    return this.followUpLeads.search(user, dto);
  }

  @Get('templates')
  listTemplates(@CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.listTemplates(user);
  }

  // Dry run: who would get it, who is left out and why, and sample messages.
  @Post('broadcasts/preview')
  @HttpCode(200)
  preview(@Body() dto: CreateFollowUpBroadcastDto, @CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.preview(user, dto);
  }

  @Post('broadcasts')
  create(@Body() dto: CreateFollowUpBroadcastDto, @CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.create(user, dto);
  }

  @Get('broadcasts')
  list(@Query() query: ListBroadcastsQueryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.list(user, query);
  }

  @Get('broadcasts/:id')
  get(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.get(user, id);
  }

  @Get('broadcasts/:id/recipients')
  recipients(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: BroadcastRecipientsQueryDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.broadcasts.recipients(user, id, query);
  }

  @Post('broadcasts/:id/cancel')
  @HttpCode(200)
  cancel(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.broadcasts.cancel(user, id);
  }
}
