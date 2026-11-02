import { Body, Controller, Delete, Get, Patch, Post, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SessionOnly } from '../../../common/auth/session-only.decorator';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppIntegrationService } from '../services/whatsapp-integration.service';
import { ConnectWhatsAppIntegrationDto } from '../dto/connect-whatsapp-integration.dto';
import { UpdateWhatsAppIntegrationDto } from '../dto/update-whatsapp-integration.dto';

// Admin/Super Admin only, same as platform-integrations — this is org-wide
// WhatsApp API credential configuration, not a per-user setting.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('integrations/whatsapp')
export class WhatsAppIntegrationController {
  constructor(private readonly service: WhatsAppIntegrationService) {}

  // Validates WABA ID + Phone Number ID + Access Token against Meta live
  // before saving anything. On success, returns the generated webhook URL +
  // verify token (shown once here, then only via reveal-verify-token).
  // Takes and returns secrets, as do reveal-verify-token and update: normal sign-in only.
  @Post()
  @SessionOnly()
  connect(@Body() dto: ConnectWhatsAppIntegrationDto, @CurrentUser() user: AuthenticatedUser) {
    return this.service.connect(user.organizationId, dto);
  }

  // Read-only status check — opened up to every role (not just Admin/Super
  // Admin) so the WhatsApp Inbox page can tell whether to show real
  // conversations or its "not connected yet" demo preview, regardless of
  // who's viewing it. Non-admins get a status-only view with no Meta
  // account identifiers or webhook URL.
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.MANAGER, UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT)
  @Get()
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.service.getForOrg(user.organizationId, user.role);
  }

  @Post('reveal-verify-token')
  @SessionOnly()
  revealVerifyToken(@CurrentUser() user: AuthenticatedUser) {
    return this.service.revealVerifyToken(user.organizationId);
  }

  // Also how a rotated/expired access token gets replaced — re-validated
  // live against Meta before the new one is saved.
  @Patch()
  @SessionOnly()
  update(@Body() dto: UpdateWhatsAppIntegrationDto, @CurrentUser() user: AuthenticatedUser) {
    return this.service.update(user.organizationId, dto);
  }

  @Post('enable')
  enable(@CurrentUser() user: AuthenticatedUser) {
    return this.service.enable(user.organizationId);
  }

  @Delete()
  disable(@CurrentUser() user: AuthenticatedUser) {
    return this.service.disable(user.organizationId);
  }

  // Unlike DELETE above (a reversible "disable"), this wipes the integration,
  // its chat history and webhook log so another number can be connected.
  @Delete('permanent')
  remove(@CurrentUser() user: AuthenticatedUser) {
    return this.service.remove(user.organizationId);
  }
}
