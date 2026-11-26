import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { AuthenticatedUser, CurrentUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppTemplatesService } from '../services/whatsapp-templates.service';
import { WhatsAppTemplateDraftDto } from '../dto/whatsapp-templates.dto';

/**
 * Follow-ups → Templates: Admins write WhatsApp message templates, submit
 * them to Meta for approval and watch their status. Templates speak for the
 * whole company, so only Admins manage them.
 */
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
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
