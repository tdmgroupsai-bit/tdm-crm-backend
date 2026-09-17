import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export class MetaApiError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly httpStatus?: number,
  ) {
    super(message);
  }
}

interface MetaErrorBody {
  error?: {
    message?: string;
    code?: number;
    error_subcode?: number;
    error_data?: { details?: string };
  };
}

/**
 * Thin wrapper around Meta's WhatsApp Cloud API (Graph API). Every call uses
 * the organization's own System User access token — nothing here is
 * app-level except the API version, which is shared.
 */
@Injectable()
export class MetaWhatsAppClientService {
  constructor(private readonly config: ConfigService) {}

  private get baseUrl(): string {
    const version = this.config.get<string>('META_GRAPH_API_VERSION') || 'v20.0';
    return `https://graph.facebook.com/${version}`;
  }

  private async request<T>(
    path: string,
    accessToken: string,
    init: RequestInit = {},
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });

    const body = (await res.json().catch(() => ({}))) as MetaErrorBody & Record<string, unknown>;

    if (!res.ok) {
      const err = body.error;
      throw new MetaApiError(
        err?.error_data?.details || err?.message || `Meta API request failed with status ${res.status}`,
        err?.code,
        err?.error_subcode,
        res.status,
      );
    }

    return body as T;
  }

  /** Confirms the access token can read this phone number — the core "are these credentials real" check. */
  async fetchPhoneNumberDetails(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<{ id: string; display_phone_number?: string; verified_name?: string }> {
    return this.request(
      `/${phoneNumberId}?fields=id,display_phone_number,verified_name`,
      accessToken,
    );
  }

  /** Confirms the token can also see the parent WABA (catches a phone number ID copied from a different account). */
  async fetchWabaDetails(wabaId: string, accessToken: string): Promise<{ id: string; name?: string }> {
    return this.request(`/${wabaId}?fields=id,name`, accessToken);
  }

  async sendTextMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    body: string,
  ): Promise<{ messages: { id: string }[] }> {
    return this.request(`/${phoneNumberId}/messages`, accessToken, {
      method: 'POST',
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'text',
        text: { preview_url: false, body },
      }),
    });
  }
}
