/**
 * @spfn/auth - Database entities
 *
 * Core authentication and authorization entities
 */

// Schema definition
export * from './schema';
export * from './custom-types';

// User entities
export * from './users';
export * from './user-profiles';
export * from './user-settings';
export * from './user-public-keys';
export * from './user-social-accounts';
export * from './verification-codes';
export * from './account-exists-notices';
export * from './signup-link-tokens';
export * from './password-reset-tokens';
export * from './key-revoke-all-tokens';
export * from './passkeys';
export * from './webauthn-challenges';
export * from './mfa-totp';
export * from './mfa-recovery-codes';
export * from './mfa-verifications';
export * from './mfa-challenges';
export * from './mfa-attempt-budgets';
export * from './device-authorizations';
export * from './device-links';
export * from './user-invitations';
export * from './account-deletion-requests';

// RBAC entities
export * from './ownership';
export * from './roles';
export * from './permissions';
export * from './role-permissions';
export * from './user-permissions';

// OAuth 2.1 authorization server entities (the server we run, not the social
// login clients we are on the other side of — see oauth2-clients.ts)
export * from './oauth2-clients';
export * from './oauth2-grants';
export * from './oauth2-authorization-codes';
export * from './oauth2-tokens';

// System entities
export * from './auth-metadata';
export * from './ops-tokens';
