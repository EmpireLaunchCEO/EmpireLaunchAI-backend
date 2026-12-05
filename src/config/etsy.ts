/**
 * ONE place that resolves Etsy's settings — the API key pair, and the OAuth
 * client + redirect URI — and builds the ONE header every Etsy v3 request must
 * carry.
 *
 * Measured live against `https://openapi.etsy.com/v3/application/listings/active`
 * with the owner's own values (23 Nov):
 *
 *   x-api-key: <keystring>              → 403 "Shared secret is required in x-api-key header."
 *   x-api-key: <keystring>:<secret>     → 200, real listings
 *
 * So a bare keystring can never work, and nothing outside this file may read the
 * Etsy environment variables — the owner's values are saved under names that read
 * oddly (her shared secret lives in ETSY_CLIENT_ID), and that mapping belongs in
 * exactly one place.
 *
 * Every value is read AT CALL TIME, never at import time: they are operator
 * settings, and a value that appears after this module loaded must still be
 * honoured. A value that is ABSENT is reported by the NAME OF THE VARIABLE that
 * is missing — never as a bare "not configured" and never as an empty string on
 * the wire.
 */

/** The environment names this module reads. A missing one is named in the error. */
export const ETSY_ENV = {
  keystring: 'ETSY_API_KEYSTRING',
  clientId: 'ETSY_CLIENT_ID',
  clientSecret: 'ETSY_CLIENT_SECRET',
  sharedSecret: 'ETSY_API_SHARED_SECRET',
  redirectUri: 'ETSY_REDIRECT_URI',
} as const;

export interface EtsyCredentials {
  /** The Etsy keystring (the public half of the API key). */
  keystring: string;
  /** The Etsy shared secret (the private half). */
  sharedSecret: string;
  /** True only when BOTH halves are present. A bare keystring is never "configured". */
  configured: boolean;
}

/** Shown to the client when Etsy cannot be called at all. Never a sign-in message. */
export const ETSY_NOT_CONFIGURED_REASON =
  'Etsy needs its keystring and shared secret saved as ETSY_API_KEYSTRING and ETSY_CLIENT_ID';

export class EtsyNotConfiguredError extends Error {
  readonly code = 'ETSY_NOT_CONFIGURED';
  /** The environment variables that have to be saved, by name. */
  readonly missing: string[];
  constructor(message: string = ETSY_NOT_CONFIGURED_REASON, missing: string[] = []) {
    super(message);
    this.name = 'EtsyNotConfiguredError';
    this.missing = missing;
  }
}

function read(name: string): string {
  return (process.env[name] || '').trim();
}

/**
 * Resolve the two halves of the Etsy key, in this order and nowhere else.
 *
 * Read at call time, never at import time: the values are operator settings and
 * a value that appears after this module loaded must still be honoured.
 */
export function resolveEtsyCredentials(): EtsyCredentials {
  const keystring = read(ETSY_ENV.keystring) || read(ETSY_ENV.clientId);
  const sharedSecret =
    read(ETSY_ENV.clientSecret) ||
    read(ETSY_ENV.sharedSecret) ||
    (read(ETSY_ENV.keystring) ? read(ETSY_ENV.clientId) : '');

  return {
    keystring,
    sharedSecret,
    configured: keystring.length > 0 && sharedSecret.length > 0,
  };
}

/** True when Etsy can actually be called (both halves present). */
export function isEtsyConfigured(): boolean {
  return resolveEtsyCredentials().configured;
}

/** The key variables that are missing, by name. Empty when both halves are saved. */
export function missingEtsyKeyVars(): string[] {
  const { keystring, sharedSecret } = resolveEtsyCredentials();
  const missing: string[] = [];
  if (!keystring) missing.push(ETSY_ENV.keystring);
  if (!sharedSecret) missing.push(ETSY_ENV.clientId);
  return missing;
}

/**
 * The one header builder. Every outbound Etsy request in this codebase takes its
 * headers from here — never a bare keystring, never a second copy of this logic.
 * Throws when Etsy is not configured rather than sending a request that must 403.
 */
export function buildEtsyHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const { keystring, sharedSecret, configured } = resolveEtsyCredentials();
  if (!configured) throw new EtsyNotConfiguredError(ETSY_NOT_CONFIGURED_REASON, missingEtsyKeyVars());
  return { ...extra, 'x-api-key': `${keystring}:${sharedSecret}` };
}

/** Everything Etsy's OAuth 2.0 (PKCE) flow needs, and what is missing for it. */
export interface EtsyOAuthConfig {
  /** Etsy calls the keystring the OAuth `client_id`. */
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** True only when the key pair AND the redirect URI are present. */
  configured: boolean;
  /** The environment variables that have to be saved, by name. */
  missing: string[];
}

/**
 * Resolve the OAuth half of the Etsy settings: the same key pair, plus the
 * redirect URI Etsy sends the client back to.
 */
export function resolveEtsyOAuth(): EtsyOAuthConfig {
  const { keystring, sharedSecret } = resolveEtsyCredentials();
  const redirectUri = read(ETSY_ENV.redirectUri);
  const missing = missingEtsyKeyVars();
  if (!redirectUri) missing.push(ETSY_ENV.redirectUri);
  return {
    clientId: keystring,
    clientSecret: sharedSecret,
    redirectUri,
    configured: missing.length === 0,
    missing,
  };
}

/** One plain sentence naming every variable Etsy sign-in still needs. */
export function etsyOAuthMissingReason(missing: string[] = resolveEtsyOAuth().missing): string {
  const names = missing.length
    ? missing.join(', ')
    : `${ETSY_ENV.keystring}, ${ETSY_ENV.clientId}, ${ETSY_ENV.redirectUri}`;
  return `Etsy sign-in needs ${names} saved on the server.`;
}
