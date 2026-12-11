/**
 * @spfn/auth/lib
 *
 * Universal Node.js library for authentication
 * 범용 Node.js 라이브러리 (모든 Node.js 환경에서 사용 가능)
 *
 * - Key generation (ES256/RS256)
 * - JWT signing and verification
 * - Session encryption (Jose JWE)
 * - Session TTL configuration
 *
 * Use Cases:
 * - Next.js API Routes
 * - Express servers
 * - Fastify servers
 * - Any Node.js environment
 */

export * from './crypto';
export * from './key-replacement-proof';
export * from './session';
export * from './config';
// Kept on the public surface where it used to live (config); the routes no
// longer use it.
export { matchOAuthCsrfCookies } from './oauth/start-cookies';
// Named rather than `export *`: `timingSafeEqualString` is an implementation
// detail of the check, and putting a comparison helper of that name on the public
// surface invites it to be mistaken for node's Buffer-based `timingSafeEqual`,
// which this package uses elsewhere.
export { CSRF_HEADER, deriveCsrfToken, matchesCsrfToken } from './csrf';
export * from './oauth';
export * from './oauth2';
export * from './one-time-token';
// Named rather than `export *`: the boot check and the test reset are the
// lifecycle's and the tests', not the application's.
export {
    DEFAULT_DELETION_ALLOW_SELF_IMMEDIATE,
    DEFAULT_DELETION_GRACE_PERIOD_DAYS,
    DEFAULT_DELETION_PURGE_CRON,
    DEFAULT_DELETION_PURGE_STRATEGY,
    configureDeletion,
    getDeletionConfig,
    type AccountDeletionPurgeUser,
    type AuthDeletionConfig,
    type PurgedAccount,
} from './deletion-config';
export * from './device-auth-config';
export * from './device-link-config';
export * from './device-code';
export * from './user-settings';
export {
    defineProfileFields,
    type ProfileFieldEntry,
    type ProfileFieldsDeclaration,
} from './profile-fields';
export * from './identity-pii';
