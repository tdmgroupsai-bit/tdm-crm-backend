import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { LeadsWebhookService } from '../services/leads-webhook.service';
import { IncomingLeadWebhookDto } from '../dto/incoming-lead-webhook.dto';

// Deliberately NO JwtAuthGuard here — this is hit directly by each
// platform's/RM's own backend, which has no way to do a login flow.
// The unguessable :token in the URL IS the authentication.
@Controller('webhooks/leads')
export class LeadsWebhookController {
  constructor(private readonly leadsWebhookService: LeadsWebhookService) {}

  @Post(':token')
  @HttpCode(HttpStatus.OK)
  async receive(
    @Param('token') token: string,
    @Body() payload: IncomingLeadWebhookDto,
    @Headers('x-webhook-secret') webhookSecret?: string,
  ) {
    const integration = await this.leadsWebhookService.findByToken(token);

    if (!integration || !integration.isActive) {
      // Deliberately vague message — don't reveal whether a token
      // exists at all, to avoid helping anyone enumerate valid ones.
      throw new NotFoundException('Webhook not found');
    }

    // Best-effort check only: enforced when this integration's
    // platform can actually send a signing header. Several portals'
    // RM-side setups won't support custom headers at all, so this
    // stays optional rather than a hard requirement on every source.
    await this.leadsWebhookService.verifySecretIfProvided(
      integration,
      webhookSecret,
    );

    // ingest() is responsible for: saving rawPayload no matter what,
    // then creating a structured Lead only if fullName/phone are
    // present, and deduping on [source, sourceLeadId].
    return this.leadsWebhookService.ingest(integration, payload);
  }
}
