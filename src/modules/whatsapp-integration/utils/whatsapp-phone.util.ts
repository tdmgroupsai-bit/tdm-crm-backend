/** Country code assumed for numbers saved without one — the CRM's leads are in India. */
export const DEFAULT_WHATSAPP_COUNTRY_CODE = '91';

/**
 * A lead's phone number as WhatsApp wants it: digits only, with the country
 * code, no "+". Numbers saved without a country code are taken as Indian
 * mobiles (10 digits starting 6–9, optionally with a leading 0). Returns null
 * when the number can't be messaged as it stands.
 */
export function toWhatsAppNumber(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  let digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;

  const plausible = (d: string) => (d.length >= 8 && d.length <= 15 ? d : null);

  if (trimmed.startsWith('+')) return plausible(digits);
  if (digits.startsWith('00')) return plausible(digits.slice(2));

  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) return /^[6-9]/.test(digits) ? DEFAULT_WHATSAPP_COUNTRY_CODE + digits : null;
  if (digits.length === 12 && digits.startsWith(DEFAULT_WHATSAPP_COUNTRY_CODE) && /^[6-9]/.test(digits[2])) {
    return digits;
  }
  return null;
}
