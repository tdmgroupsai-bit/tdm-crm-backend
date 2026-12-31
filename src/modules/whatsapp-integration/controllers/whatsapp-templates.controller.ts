import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { AuthenticatedUser, CurrentUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppTemplatesService } from '../services/whatsapp-templates.service';
import { WhatsAppTemplateDraftDto } from '../dto/whatsapp-templates.dto';

/**
 * Follow-ups → Templates: people with `settings.manage` (MD, Directors,
 * system admins) write WhatsApp message templates, submit
 * them to Meta for approval and watch their status. Templates speak for the
 * whole company, so only they manage them.
 */
@UseGuards(JwtAuthGuard)
@RequirePermission('settings.manage')
@Controller('follow-ups/manage-templates')
export class WhatsAppTemplatesController {
  constructor(private readonly templates: WhatsAppTemplatesService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.templates.list(user);
  }

  @Post()
  create(@Body() dto: WhatsAppTemplateDraftDto, @CurrentUser() user: AuthenticatedUser) {
    return this.templates.create(user, dto);
  }

  // Edit a rejected or paused template and send it back for review.
  @Put(':id')
  resubmit(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: WhatsAppTemplateDraftDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.templates.resubmit(user, id, dto);
  }

  // By Meta's template id, so templates made in WhatsApp Manager can be deleted too.
  @Delete('meta/:metaTemplateId')
  remove(@Param('metaTemplateId') metaTemplateId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.templates.remove(user, metaTemplateId);
  }
}
