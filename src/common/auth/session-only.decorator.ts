import { SetMetadata } from '@nestjs/common';

export const SESSION_ONLY_KEY = 'sessionOnly';

/**
 * The route needs a normal CRM sign-in and refuses personal access tokens:
 * it takes or reveals passwords or integration secrets, or mints new tokens.
 * Apps acting for the user (the AI connector) never get to these.
 */
export const SessionOnly = () => SetMetadata(SESSION_ONLY_KEY, true);
