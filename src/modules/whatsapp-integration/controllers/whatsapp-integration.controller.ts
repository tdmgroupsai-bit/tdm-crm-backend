import { Body, Controller, Delete, Get, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SessionOnly } from '../../../common/auth/session-only.decorator';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { hasPermission } from '../../../common/access/access.util';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppIntegrationService } from '../services/whatsapp-integration.service';
import { ConnectWhatsAppIntegrationDto } from '../dto/connect-whatsapp-integration.dto';
import { UpdateWhatsAppIntegrationDto } from '../dto/update-whatsapp-integration.dto';

// `settings.manage` (MD, Directors, system admins), same as
// platform-integrations — this is org-wide WhatsApp API credential
// configuration, not a per-user setting. Only the status read (GET) is open
// to everyone; it's marked with an empty @RequirePermission() to override.
@UseGuards(JwtAuthGuard)
@RequirePermission('settings.manage')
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

  // Read-only status check — opened up to everyone (not just people who
  // manage settings) so the WhatsApp Inbox page can tell whether to show real
  // conversations or its "not connected yet" demo preview, regardless of
  // who's viewing it. Everyone without `settings.manage` gets a status-only view with no Meta
  // account identifiers or webhook URL.
  @RequirePermission()
  @Get()
  get(@CurrentUser() user: AuthenticatedUser) {
    return this.service.getForOrg(user.organizationId, hasPermission(user, 'settings.manage'));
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
