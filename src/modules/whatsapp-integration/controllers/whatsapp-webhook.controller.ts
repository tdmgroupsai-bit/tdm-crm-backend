import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { WhatsAppWebhookService } from '../services/whatsapp-webhook.service';

// Deliberately NO JwtAuthGuard — this is hit directly by Meta's servers,
// which can't do a login flow. The unguessable :slug in the URL plus the
// verifyToken handshake below IS the authentication, same trust model as
// the existing /webhooks/leads/:token endpoint.
@Controller('webhooks/whatsapp')
export class WhatsAppWebhookController {
  constructor(private readonly webhookService: WhatsAppWebhookService) {}

  // Meta's one-time subscription handshake: it GETs this URL with
  // hub.mode=subscribe&hub.verify_token=...&hub.challenge=... and expects
  // the raw challenge string echoed back if the token matches. This is also
  // the moment we flip the integration from Pending -> Connected.
  @Get(':slug')
  async verify(
    @Param('slug') slug: string,
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') verifyToken: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: Response,
  ) {
    const integration = await this.webhookService.findBySlug(slug);

    if (
      !integration ||
      !integration.isActive ||
      mode !== 'subscribe' ||
      !this.webhookService.isVerifyTokenValid(integration, verifyToken)
    ) {
      res.status(HttpStatus.FORBIDDEN).send('Verification failed');
      return;
    }

    await this.webhookService.markVerified(integration.id);

    res.status(HttpStatus.OK).send(challenge);
  }

  @Post(':slug')
  @HttpCode(HttpStatus.OK)
  async receive(@Param('slug') slug: string, @Body() payload: Record<string, unknown>) {
    const integration = await this.webhookService.findBySlug(slug);

    // Always 200 — Meta retries aggressively (and eventually disables the
    // webhook) on non-2xx responses, so an unknown/inactive slug is
    // swallowed silently rather than surfaced as an error to Meta.
    if (!integration || !integration.isActive) {
      return { status: 'ignored' };
    }

    await this.webhookService.handleEvent(integration, payload as never);

    return { status: 'received' };
  }
}
