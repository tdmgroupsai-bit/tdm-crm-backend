import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppMessagingService } from '../services/whatsapp-messaging.service';
import { SendWhatsAppMessageDto } from '../dto/send-whatsapp-message.dto';

// Feeds the WhatsApp Inbox page: every WhatsApp-sourced lead the caller can
// see (scoped the same way as /leads), each with a last-message preview.
@UseGuards(JwtAuthGuard)
@Controller('whatsapp/inbox')
export class WhatsAppInboxController {
  constructor(private readonly messagingService: WhatsAppMessagingService) {}

  @Get()
  listInbox(@CurrentUser() user: AuthenticatedUser) {
    return this.messagingService.listInbox(user);
  }
}

// Lead-scoped WhatsApp thread — lives here rather than on LeadsController so
// all WhatsApp-specific logic (Meta API calls, 24h window, access checks)
// stays contained in this module.
@UseGuards(JwtAuthGuard)
@Controller('leads/:leadId/whatsapp')
export class WhatsAppChatController {
  constructor(private readonly messagingService: WhatsAppMessagingService) {}

  @Get('messages')
  listMessages(@Param('leadId') leadId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.messagingService.listMessages(user, leadId);
  }

  @Post('messages')
  sendMessage(
    @Param('leadId') leadId: string,
    @Body() dto: SendWhatsAppMessageDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.messagingService.sendMessage(user, leadId, dto.text);
  }
}
