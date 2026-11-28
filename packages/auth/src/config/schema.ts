/**
 * Auth Environment Variable Schema
 *
 * Centralized schema definition for all environment variables used in @spfn/auth.
 * This provides type safety, validation, and documentation for Auth configuration.
 *
 * @module config/schema
 */

import {
    defineEnvSchema,
    envString,
    envNumber,
    envBoolean,
    envEnum,
    createSecureSecretParser,
    createPasswordParser,
    parseNumber,
} from '@spfn/core/env';

import { parseDuration } from '../lib/duration';

/**
 * Accept a session lifetime only in a form `getSessionTtl` can read, so a
 * malformed `SPFN_AUTH_SESSION_TTL` is refused when the environment is
 * validated rather than at the first sign-in. The value stays a string.
 */
function parseSessionTtl(value: string): string
{
    parseDuration(value);

    return value;
}

/** The largest delay `setTimeout` honours, and so the largest `.timeout()` accepts. */
const MAX_TIMEOUT_MS = 2147483647;

/**
 * Accept a guard timeout only in a form the route builder's `.timeout()` takes —
 * finite, above 0, at most `MAX_TIMEOUT_MS` — so a malformed
 * `SPFN_AUTH_GUARD_TIMEOUT` is refused when the environment is validated rather
 * than as a `TypeError` inside every guarded render.
 */
function parseGuardTimeout(value: string): number
{
    const ms = parseNumber(value, { max: MAX_TIMEOUT_MS });

    if (!(ms > 0))
    {
        throw new Error('Must be greater than 0');
    }

    return ms;
}

/**
 * Auth environment variable schema
 *
 * Defines all Auth environment variables with:
 * - Type information
 * - Default values
 * - Validation rules
 * - Documentation
 *
 * @example
 * ```typescript
 * import { envSchema } from '@spfn/auth/config';
 *
 * // Access schema information
 * console.log(envSchema.SPFN_AUTH_SESSION_SECRET.description);
 * console.log(envSchema.SPFN_AUTH_JWT_EXPIRES_IN.default);
 * ```
 */
export const authEnvSchema = defineEnvSchema({
    // ============================================================================
    // Session Configuration
    // ============================================================================
    SPFN_AUTH_SESSION_SECRET: {
        ...envString({
            description: 'Session encryption secret (minimum 32 characters for AES-256)',
            required: true,
            fallbackKeys: ['SESSION_SECRET'],
            validator: createSecureSecretParser({
                minLength: 32,
                minUniqueChars: 16,
                minEntropy: 3.5,
            }),
            sensitive: true,
            nextjs: true, // Required for Next.js RSC session validation
            examples: [
                'my-super-secret-session-key-at-least-32-chars-long',
                'use-a-cryptographically-secure-random-string-here',
            ],
        }),
    },

    SPFN_AUTH_SESSION_TTL: {
        ...envString({
            description: 'Session TTL (time to live) - supports duration strings like \'7d\', \'12h\', \'45m\'',
            default: '7d',
            required: false,
            validator: parseSessionTtl,
            nextjs: true, // May be needed for session validation in Next.js RSC
            examples: ['7d', '30d', '12h', '45m', '3600'],
        }),
    },

    SPFN_AUTH_SESSION_TTL_REMEMBER: {
        ...envString({
            description: 'Lifetime of a kept session — one whose sign-in posted `remember: true` ("keep me signed in"). Same forms as SPFN_AUTH_SESSION_TTL. The client chooses only whether a session is kept; both lifetimes are set here.',
            default: '30d',
            required: false,
            validator: parseSessionTtl,
            nextjs: true, // Read by the Next.js proxy when it seals a kept session
            examples: ['30d', '14d', '90d'],
        }),
    },

    // ============================================================================
    // JWT Configuration
    // ============================================================================
    SPFN_AUTH_JWT_SECRET: {
        ...envString({
            description: 'JWT signing secret for server-signed tokens (legacy mode)',
            default: 'dev-secret-key-change-in-production',
            required: false,
            examples: [
                'your-jwt-secret-key-here',
                'use-different-from-session-secret',
            ],
        }),
    },

    SPFN_AUTH_JWT_EXPIRES_IN: {
        ...envString({
            description: 'JWT token expiration time (e.g., \'7d\', \'24h\', \'1h\')',
            default: '7d',
            required: false,
            examples: ['7d', '24h', '1h', '30m'],
        }),
    },

    // ============================================================================
    // Security Configuration
    // ============================================================================
    SPFN_AUTH_COOKIE_SECURE: {
        ...envBoolean({
            description: 'Override cookie Secure flag. Defaults to NODE_ENV === "production". Set to false for HTTP-only environments (e.g. bastion over plain HTTP).',
            required: false,
            nextjs: true,
            examples: [true, false],
        }),
    },

    SPFN_AUTH_CSRF: {
        ...envString({
            description: 'CSRF protection for cookie-session mutations in the Next.js proxy: off | warn | enforce. Unset behaves as "warn" (log what would be refused, allow it through). configureAuth({ csrf: { mode } }) takes precedence.',
            required: false,
            nextjs: true, // The check runs in the Next.js proxy
            examples: ['enforce', 'warn', 'off'],
        }),
    },

    SPFN_AUTH_BCRYPT_SALT_ROUNDS: {
        ...envNumber({
            description: 'Bcrypt salt rounds (cost factor, higher = more secure but slower)',
            default: 12,
            required: false,
            examples: [10, 12, 14],
        }),
        key: 'SPFN_AUTH_BCRYPT_SALT_ROUNDS',
    },

    SPFN_AUTH_VERIFICATION_TOKEN_SECRET: {
        ...envString({
            description: 'Verification token secret for email verification, password reset, etc.',
            required: true,
            examples: [
                'your-verification-token-secret',
                'can-be-different-from-jwt-secret',
            ],
        }),
    },

    SPFN_AUTH_TOKEN_ENCRYPTION_KEYS: {
        ...envString({
            description: 'Backend-only OAuth token encryption keyring. Comma-separated <keyId>:<base64-encoded 32-byte key> entries; the first key encrypts new values and remaining keys decrypt during rotation.',
            required: false,
            sensitive: true,
            examples: [
                'v2:<base64-encoded-32-byte-key>,v1:<previous-base64-encoded-32-byte-key>',
            ],
        }),
    },

    // ============================================================================
    // Admin Account Configuration
    // ============================================================================
    SPFN_AUTH_ADMIN_ACCOUNTS: {
        ...envString({
            description: 'JSON array of admin accounts (recommended for multiple admins)',
            required: false,
            examples: [
                '[{"email":"admin@example.com","password":"secure-pass","role":"admin"}]',
                '[{"email":"super@example.com","password":"pass1","role":"superadmin"},{"email":"admin@example.com","password":"pass2","role":"admin"}]',
            ],
        }),
    },

    SPFN_AUTH_ADMIN_EMAILS: {
        ...envString({
            description: 'Comma-separated list of admin emails (legacy CSV format)',
            required: false,
            examples: [
                'admin@example.com,user@example.com',
                'super@example.com,admin@example.com,user@example.com',
            ],
        }),
    },

    SPFN_AUTH_ADMIN_PASSWORDS: {
        ...envString({
            description: 'Comma-separated list of admin passwords (legacy CSV format)',
            required: false,
            examples: [
                'admin-pass,user-pass',
                'super-pass,admin-pass,user-pass',
            ],
        }),
    },

    SPFN_AUTH_ADMIN_ROLES: {
        ...envString({
            description: 'Comma-separated list of admin roles (legacy CSV format)',
            required: false,
            examples: [
                'admin,user',
                'superadmin,admin,user',
            ],
        }),
    },

    SPFN_AUTH_ADMIN_EMAIL: {
        ...envString({
            description: 'Single admin email (simplest format)',
            required: false,
            examples: ['admin@example.com'],
        }),
    },

    SPFN_AUTH_ADMIN_PASSWORD: {
        ...envString({
            description: 'Single admin password (simplest format)',
            required: false,
            validator: createPasswordParser({
                minLength: 8,
                requireUppercase: true,
                requireLowercase: true,
                requireNumber: true,
                requireSpecial: true,
            }),
            sensitive: true,
            examples: ['SecureAdmin123!'],
        }),
    },

    // ============================================================================
    // Role Email-Domain Policy
    // ============================================================================
    SPFN_AUTH_ROLE_EMAIL_DOMAINS: {
        ...envString({
            description: 'Per-role allow-list of email domains: "role=domain[,domain]" entries separated by ";". '
                + 'A listed role is granted and resolved only for an account with a verified email under one of its '
                + 'domains (exact match, IDNA-normalised); anyone else resolves to the "user" role. Unlisted roles '
                + 'are unrestricted; unset means no policy. Boot refuses a malformed value, a restriction on "user", '
                + 'an unknown role, and a superadmin restriction no stored superadmin satisfies.',
            required: false,
            examples: [
                'admin=example.com',
                'admin=example.com;support=example.com,partner.example',
            ],
        }),
    },

    // ============================================================================
    // Username Configuration
    // ============================================================================
    SPFN_AUTH_RESERVED_USERNAMES: {
        ...envString({
            description: 'Comma-separated list of reserved usernames that cannot be registered',
            required: false,
            default: 'admin,root,system,support,help,moderator,superadmin',
            examples: [
                'admin,root,system,support,help',
                'admin,root,system,support,help,moderator,superadmin,operator',
            ],
        }),
    },

    SPFN_AUTH_USERNAME_MIN_LENGTH: {
        ...envNumber({
            description: 'Minimum username length',
            default: 3,
            required: false,
            examples: [2, 3, 4],
        }),
    },

    SPFN_AUTH_USERNAME_MAX_LENGTH: {
        ...envNumber({
            description: 'Maximum username length',
            default: 30,
            required: false,
            examples: [20, 30, 50],
        }),
    },

    // ============================================================================
    // Verified-email signup
    // ============================================================================
    SPFN_AUTH_SIGNUP_LINK_TTL_MINUTES: {
        ...envNumber({
            description: 'How long an emailed signup confirmation link stays valid. Long enough to survive a mail delay, short enough that a link left in an inbox stops working.',
            default: 30,
            required: false,
            examples: [15, 30, 60],
        }),
    },

    SPFN_AUTH_SIGNUP_SETUP_TTL_MINUTES: {
        ...envNumber({
            description: 'How long the password-setup session opened by a confirmation link stays valid. Covers one sitting at the password form, not an abandoned tab.',
            default: 15,
            required: false,
            examples: [10, 15, 30],
        }),
    },

    SPFN_AUTH_SIGNUP_CONFIRM_PATH: {
        ...envString({
            description: 'App page the emailed confirmation link opens, as a path on {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. The page reads the token from the query string and posts it to /_auth/signup/email/confirm; it is a page in your app, not an API route.',
            default: '/signup/confirm',
            required: false,
            examples: ['/signup/confirm', '/auth/confirm', '/join/verify'],
        }),
    },

    // ============================================================================
    // Password reset (verified email)
    // ============================================================================
    SPFN_AUTH_PASSWORD_RESET_LINK_TTL_MINUTES: {
        ...envNumber({
            description: 'How long an emailed password reset link stays valid. Long enough to survive a mail delay, short enough that a link left in an inbox stops working.',
            default: 30,
            required: false,
            examples: [15, 30, 60],
        }),
    },

    SPFN_AUTH_PASSWORD_RESET_SETUP_TTL_MINUTES: {
        ...envNumber({
            description: 'How long the password-setup session opened by a reset link stays valid. Covers one sitting at the new-password form, not an abandoned tab.',
            default: 15,
            required: false,
            examples: [10, 15, 30],
        }),
    },

    SPFN_AUTH_PASSWORD_RESET_CONFIRM_PATH: {
        ...envString({
            description: 'App page the emailed reset link opens, as a path on {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. The page reads the token from the query string and posts it to /_auth/password/reset/confirm; it is a page in your app, not an API route.',
            default: '/password/reset',
            required: false,
            examples: ['/password/reset', '/auth/reset', '/forgot/new-password'],
        }),
    },

    // ============================================================================
    // Signed sign-out-everywhere link
    // ============================================================================
    SPFN_AUTH_REVOKE_ALL_LINK_TTL_MINUTES: {
        ...envNumber({
            description: 'How long a signed sign-out-everywhere link stays valid. The same default as the other two link flows: long enough to survive a mail delay, short enough that a link left in an inbox stops working — and this one signs every device out.',
            default: 30,
            required: false,
            examples: [15, 30, 60],
        }),
    },

    SPFN_AUTH_REVOKE_ALL_CONFIRM_PATH: {
        ...envString({
            description: 'App page the sign-out-everywhere link opens, as a path on {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. The page reads the token from the query string and posts it to /_auth/keys/revoke-all/confirm to describe the link, then to /_auth/keys/revoke-all/consume when the owner confirms; it is a page in your app, not an API route.',
            default: '/account/revoke-all',
            required: false,
            examples: ['/account/revoke-all', '/security/sign-out-everywhere'],
        }),
    },

    // ============================================================================
    // Terminal link page (#524)
    // ============================================================================
    SPFN_AUTH_TERMINAL_LINK_PATH: {
        ...envString({
            description: 'App page an administrator opens to let a terminal in by a narrowed device link, as a path on {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}; a full URL is reduced to its path. GET /_auth/device/link/terminal answers its URL, so the spfn CLI sends the operator there instead of asking for a password. No default: setting it states that the page exists, so deploy the page first. Boot is refused when it is set with no app URL, with a value that names no page, or while the deviceLink channel is off. It is a page in your app, not an API route.',
            required: false,
            examples: ['/admin/terminal'],
        }),
    },

    // ============================================================================
    // Link mail delivery
    // ============================================================================
    SPFN_AUTH_LINK_MAIL_DELIVERY: {
        ...envEnum(['auto', 'inline', 'queued'] as const, {
            description: 'Who sends signup-link, password-reset and account-exists mail. \'auto\' (default) queues it on auth.link-mail when pg-boss is initialised and sends it on the request path when it is not; \'queued\' always queues and surfaces an enqueue failure; \'inline\' always sends on the request path, which makes how long the request took reveal whether the address has an account.',
            default: 'auto',
            required: false,
            examples: ['auto', 'inline', 'queued'],
        }),
    },

    // ============================================================================
    // Passkeys (WebAuthn)
    // ============================================================================
    SPFN_AUTH_PASSKEY_RP_ID: {
        ...envString({
            description: 'Domain passkeys are bound to — a registrable domain with no protocol and no port. Defaults to the host of {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. Set it explicitly when the app is served from several hosts that share a domain; every origin below must be that host or a subdomain of it. Changing it orphans every passkey already enrolled.',
            required: false,
            examples: ['example.com', 'app.example.com', 'localhost'],
        }),
    },

    SPFN_AUTH_PASSKEY_RP_NAME: {
        ...envString({
            description: "Name the authenticator's own prompt shows the user. Defaults to the relying party ID.",
            required: false,
            examples: ['Acme', 'Acme Staging'],
        }),
    },

    SPFN_AUTH_PASSKEY_ORIGINS: {
        ...envString({
            description: 'Comma-separated full origins allowed to run a passkey ceremony. Defaults to the origin of {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. Each must be https (http only for localhost) and must be the relying party ID or a subdomain of it. Checked at boot: a value that breaks either rule refuses to start, because it would otherwise surface as the browser refusing every ceremony.',
            required: false,
            examples: ['https://app.example.com', 'https://app.example.com,https://admin.example.com', 'http://localhost:3000'],
        }),
    },

    SPFN_AUTH_PASSKEY_USER_VERIFICATION: {
        ...envString({
            description: "How hard the authenticator must prove the person is present: 'preferred' or 'required'. 'discouraged' is refused at boot — a passkey is the whole credential here, so an assertion that skipped user verification would sign someone in on an unlocked device alone. Second factors do not read this: an assertion counts as one only when it carried user verification itself.",
            default: 'preferred',
            required: false,
            examples: ['preferred', 'required'],
        }),
    },

    SPFN_AUTH_PASSKEY_CHALLENGE_TTL_SECONDS: {
        ...envNumber({
            description: 'How long the challenge minted by a passkey options call stays presentable. One ceremony at the authenticator, not an abandoned tab.',
            default: 300,
            required: false,
            examples: [120, 300, 600],
        }),
    },

    SPFN_AUTH_PASSKEY_RECENT_AUTH_MINUTES: {
        ...envNumber({
            description: 'How recently the calling device key must have been registered for enrolling or revoking a passkey to go through without the current password. Older than this and the request needs `currentPassword`; an account with no password has to sign in again. Also the window for linking and unlinking a provider when configureAuth({ oauthLink: { recentAuthMinutes } }) is not set.',
            default: 10,
            required: false,
            examples: [5, 10, 30],
        }),
    },

    // ============================================================================
    // Second factor (MFA)
    // ============================================================================
    SPFN_AUTH_MFA_ISSUER: {
        ...envString({
            description: 'Name the authenticator app files this account under, carried in the otpauth:// URI. Defaults to the passkey relying-party name, then to the host of {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. Changing it after people have enrolled only relabels the entry in their app; the codes keep working.',
            required: false,
            examples: ['Acme', 'Acme Staging'],
        }),
    },

    SPFN_AUTH_MFA_STEP_UP_MINUTES: {
        ...envNumber({
            description: 'How recently an enrolled account must have proved its second factor on the calling device for a sensitive change (password change, sign out everywhere, disabling MFA, passkey management) to go through. Older than this and the request is 403 STEP_UP_REQUIRED until POST /_auth/mfa/step-up succeeds. Unenrolled accounts are unaffected.',
            default: 10,
            required: false,
            examples: [5, 10, 30],
        }),
    },

    SPFN_AUTH_MFA_CONFIRM_PATH: {
        ...envString({
            description: 'App page that asks for the second factor after a 202 sign-in, as a path on {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}. When a social sign-in needs a step-up, createOAuthCallbackHandler redirects the browser there with ?challenge=, and the Next.js proxy adds it to the oauthFinalize 202 as mfaPath so OAuthCallback navigates there too; a full URL is reduced to its path; the page posts that challenge and a code to /_auth/mfa/verify. It is a page in your app, not an API route.',
            default: '/auth/mfa',
            required: false,
            examples: ['/auth/mfa', '/sign-in/two-factor'],
        }),
    },

    SPFN_AUTH_MFA_CHALLENGE_TTL_MINUTES: {
        ...envNumber({
            description: 'How long a new-device second-factor challenge stays spendable. A sign-in on an enrolled account from a device it has never seen answers 202 with a challenge instead of a session, and the key it registered is inactive until POST /_auth/mfa/verify spends it. This is how long the person has to reach for their authenticator — and how long an attacker holding only the password has. The Next.js proxy seals its pending cookie for the same span.',
            default: 10,
            required: false,
            examples: [5, 10, 15],
        }),
    },

    // ============================================================================
    // Session binding (#97)
    // ============================================================================
    SPFN_AUTH_BOUND_KEY_TTL_HOURS: {
        ...envNumber({
            description: 'How long a session key bound to a passkey lives. This is the window in which a copied session cookie is still indistinguishable from the original, so it is hours rather than days; past it the browser runs one WebAuthn ceremony and gets a new key. Only applies to accounts that turned session binding on.',
            default: 24,
            required: false,
            examples: [8, 24, 72],
        }),
    },

    SPFN_AUTH_BOUND_KEY_RENEW_GRACE_HOURS: {
        ...envNumber({
            description: 'How long after a bound key expires a passkey renewal is still offered. Past it the account signs in again. Open-ended grace would make an expired key a long-lived key with extra steps.',
            default: 168,
            required: false,
            examples: [24, 168, 720],
        }),
    },

    SPFN_AUTH_CONCURRENT_USE_WINDOW_MS: {
        ...envNumber({
            description: 'How far apart two sightings of one device key from two client addresses still count as concurrent use, surfaced as `concurrentUseAtMillis` on the key list. A signal for the owner to read, never a refusal — addresses change legitimately. Meaningful only where proxy-guard is configured, since without it every web request carries the Next.js server\'s address.',
            default: 300000,
            required: false,
            examples: [60000, 300000, 900000],
        }),
    },

    SPFN_AUTH_SESSION_RENEW_PATH: {
        ...envString({
            description: 'Page in your app that runs the renewal ceremony. `RequireAuth` redirects a bound session whose key expired here instead of to the sign-in page; the page calls `renewSession(api)` and returns the user to where they were. Override per guard with the `renewalPath` prop.',
            default: '/auth/renew',
            required: false,
            nextjs: true, // Read by RequireAuth, which renders in the Next.js runtime
            examples: ['/auth/renew', '/session/renew'],
        }),
    },

    // ============================================================================
    // Guards
    // ============================================================================
    SPFN_AUTH_GUARD_TIMEOUT: {
        ...envNumber({
            description: 'Timeout in milliseconds of the server-side session lookup behind the guards (`RequireAuth`, `RequireRole`, `RequirePermission` and the helpers in `@spfn/auth/nextjs/server`). Unset, the lookup waits as long as the API client does (`SERVER_TIMEOUT`, 120 s by default). A lookup that times out is an error, not a sign-out: it is thrown for the app\'s error boundary, the cookies stay and nobody is redirected to sign in; a few seconds is a reasonable value.',
            required: false,
            validator: parseGuardTimeout,
            nextjs: true, // Read by the guards, which render in the Next.js runtime
            examples: [3000, 5000, 10000],
        }),
    },

    // ============================================================================
    // App URL
    //
    // SPFN_API_URL, NEXT_PUBLIC_SPFN_API_URL and SPFN_APP_URL belong to
    // @spfn/core; read them from `env` in '@spfn/core/config'.
    // ============================================================================
    NEXT_PUBLIC_SPFN_APP_URL: {
        ...envString({
            description: 'Public-facing Next.js app URL for browser redirects (e.g. OAuth redirect). Falls back to SPFN_APP_URL (declared by @spfn/core) if not set; with neither set, every flow that builds an app URL fails with an error naming both.',
            required: false,
            examples: [
                'https://app.example.com',
                'http://localhost:3000',
            ],
        }),
    },

    // ============================================================================
    // OAuth Configuration - Google
    // ============================================================================
    SPFN_AUTH_GOOGLE_CLIENT_ID: {
        ...envString({
            description: 'Google OAuth 2.0 Client ID. When set, Google OAuth routes are automatically enabled.',
            required: false,
            examples: ['123456789-abc123.apps.googleusercontent.com'],
        }),
    },

    SPFN_AUTH_GOOGLE_CLIENT_SECRET: {
        ...envString({
            description: 'Google OAuth 2.0 Client Secret',
            required: false,
            sensitive: true,
            examples: ['GOCSPX-abcdefghijklmnop'],
        }),
    },

    SPFN_AUTH_GOOGLE_SCOPES: {
        ...envString({
            description: 'Comma-separated Google OAuth scopes. Defaults to "email,profile" if not set.',
            required: false,
            examples: [
                'email,profile',
                'email,profile,https://www.googleapis.com/auth/gmail.readonly',
                'email,profile,https://www.googleapis.com/auth/calendar.readonly',
            ],
        }),
    },

    SPFN_AUTH_GOOGLE_REDIRECT_URI: {
        ...envString({
            description: 'Google OAuth callback URL. Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/google/callback. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start. The one case for an override elsewhere is the direct POST /_auth/oauth/start flow on a split deployment (no Next.js interceptor, so its CSRF cookie is on the API host), which also needs SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off.',
            required: false,
            examples: [
                'https://app.example.com/_auth/oauth/google/callback',
                'http://localhost:3000/_auth/oauth/google/callback',
            ],
        }),
    },

    // ============================================================================
    // OAuth Configuration - Kakao
    // ============================================================================
    SPFN_AUTH_KAKAO_CLIENT_ID: {
        ...envString({
            description: 'Kakao Login REST API key. Used as the OAuth client_id.',
            required: false,
            examples: ['your-kakao-rest-api-key'],
        }),
    },

    SPFN_AUTH_KAKAO_CLIENT_SECRET: {
        ...envString({
            description: 'Kakao Login client secret. Required when the Kakao client-secret feature is enabled.',
            required: false,
            sensitive: true,
            examples: ['your-kakao-client-secret'],
        }),
    },

    SPFN_AUTH_KAKAO_ADMIN_KEY: {
        ...envString({
            description: 'Kakao app admin key. Required to verify the User Unlinked webhook (Authorization: KakaoAK header).',
            required: false,
            sensitive: true,
            examples: ['your-kakao-admin-key'],
        }),
    },

    SPFN_AUTH_KAKAO_SCOPES: {
        ...envString({
            description: 'Comma-separated Kakao consent scopes. Defaults to account_email.',
            required: false,
            examples: ['account_email'],
        }),
    },

    SPFN_AUTH_KAKAO_REDIRECT_URI: {
        ...envString({
            description: 'Kakao OAuth callback URL. Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/kakao/callback. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start. The one case for an override elsewhere is the direct POST /_auth/oauth/start flow on a split deployment (no Next.js interceptor, so its CSRF cookie is on the API host), which also needs SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off.',
            required: false,
            examples: ['https://app.example.com/_auth/oauth/kakao/callback'],
        }),
    },

    // ============================================================================
    // OAuth Configuration - Naver
    // ============================================================================
    SPFN_AUTH_NAVER_CLIENT_ID: {
        ...envString({
            description: 'Naver Login OAuth client ID.',
            required: false,
            examples: ['your-naver-client-id'],
        }),
    },

    SPFN_AUTH_NAVER_CLIENT_SECRET: {
        ...envString({
            description: 'Naver Login OAuth client secret.',
            required: false,
            sensitive: true,
            examples: ['your-naver-client-secret'],
        }),
    },

    SPFN_AUTH_NAVER_REDIRECT_URI: {
        ...envString({
            description: 'Naver OAuth callback URL. Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/naver/callback. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start. The one case for an override elsewhere is the direct POST /_auth/oauth/start flow on a split deployment (no Next.js interceptor, so its CSRF cookie is on the API host), which also needs SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off.',
            required: false,
            examples: ['https://app.example.com/_auth/oauth/naver/callback'],
        }),
    },

    // ============================================================================
    // OAuth Configuration - GitHub
    // ============================================================================
    SPFN_AUTH_GITHUB_CLIENT_ID: {
        ...envString({
            description: 'GitHub OAuth app client ID. When set, GitHub OAuth routes are automatically enabled.',
            required: false,
            examples: ['Iv1.abc123def456'],
        }),
    },

    SPFN_AUTH_GITHUB_CLIENT_SECRET: {
        ...envString({
            description: 'GitHub OAuth app client secret.',
            required: false,
            sensitive: true,
            examples: ['your-github-client-secret'],
        }),
    },

    SPFN_AUTH_GITHUB_SCOPES: {
        ...envString({
            description: 'Comma-separated GitHub OAuth scopes. Defaults to "read:user,user:email".',
            required: false,
            examples: ['read:user,user:email'],
        }),
    },

    SPFN_AUTH_GITHUB_REDIRECT_URI: {
        ...envString({
            description: 'GitHub OAuth callback URL. Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/github/callback. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start. The one case for an override elsewhere is the direct POST /_auth/oauth/start flow on a split deployment (no Next.js interceptor, so its CSRF cookie is on the API host), which also needs SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off.',
            required: false,
            examples: ['https://app.example.com/_auth/oauth/github/callback'],
        }),
    },

    // ============================================================================
    // OAuth Configuration - Battle.net
    // ============================================================================
    SPFN_AUTH_BATTLENET_CLIENT_ID: {
        ...envString({
            description: 'Battle.net API client ID (develop.battle.net). When set together with the secret, Battle.net OAuth is enabled.',
            required: false,
            examples: ['your-battlenet-client-id'],
        }),
    },

    SPFN_AUTH_BATTLENET_CLIENT_SECRET: {
        ...envString({
            description: 'Battle.net API client secret.',
            required: false,
            sensitive: true,
            examples: ['your-battlenet-client-secret'],
        }),
    },

    SPFN_AUTH_BATTLENET_REGION: {
        ...envString({
            description: 'Which Battle.net OAuth host the provider talks to: "global" (https://oauth.battle.net, the default) or "cn" (https://oauth.battlenet.com.cn). Any other value refuses the first Battle.net request.',
            required: false,
            examples: ['global', 'cn'],
        }),
    },

    SPFN_AUTH_BATTLENET_SCOPES: {
        ...envString({
            description: 'Comma-separated Battle.net OAuth scopes. Defaults to "openid", which releases the account id and the BattleTag and nothing else. Game scopes (e.g. "sc2.profile") are added here.',
            required: false,
            examples: ['openid', 'openid,sc2.profile'],
        }),
    },

    SPFN_AUTH_BATTLENET_REDIRECT_URI: {
        ...envString({
            description: 'Battle.net OAuth callback URL. Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/battlenet/callback. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start.',
            required: false,
            examples: ['https://app.example.com/_auth/oauth/battlenet/callback'],
        }),
    },

    SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK: {
        ...envString({
            description: 'Boot-time check of the six SPFN_AUTH_<PROVIDER>_REDIRECT_URI overrides: each one that is set must sit on the web app origin ({NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}) at /_auth/oauth/<provider>/callback, because the callback CSRF cookie is host-only. "off" is the only value that disables the check — unset, "on" and anything else all run it.',
            required: false,
            examples: ['off'],
        }),
    },

    // ============================================================================
    // OAuth Configuration - Apple (Sign in with Apple, web flow)
    // ============================================================================
    SPFN_AUTH_APPLE_SERVICES_ID: {
        ...envString({
            description: 'Apple Services ID — the web client_id of Sign in with Apple, and the id_token audience of the web flow. Also accepted as a native id_token audience beside SPFN_AUTH_APPLE_CLIENT_IDS. The web flow (browser and Android) is enabled when this, SPFN_AUTH_APPLE_TEAM_ID, SPFN_AUTH_APPLE_KEY_ID and exactly one of SPFN_AUTH_APPLE_PRIVATE_KEY / SPFN_AUTH_APPLE_PRIVATE_KEY_FILE are set. Checked at boot: setting any of the five without the rest refuses to start.',
            required: false,
            examples: ['com.example.app.web'],
        }),
    },

    SPFN_AUTH_APPLE_TEAM_ID: {
        ...envString({
            description: 'Apple Developer Team ID — the issuer (iss) of the client secret JWT the web flow signs for the token request. Checked at boot together with the other Apple web variables.',
            required: false,
            examples: ['ABCDE12345'],
        }),
    },

    SPFN_AUTH_APPLE_KEY_ID: {
        ...envString({
            description: 'Key ID of the Sign in with Apple key — the kid header of the client secret JWT. Checked at boot together with the other Apple web variables.',
            required: false,
            examples: ['XYZ987ABCD'],
        }),
    },

    SPFN_AUTH_APPLE_PRIVATE_KEY: {
        ...envString({
            description: 'The Sign in with Apple key (.p8, PKCS#8 EC P-256 PEM) that signs the client secret JWT. Literal newlines or the two characters \\n are both accepted. Set exactly one of this and SPFN_AUTH_APPLE_PRIVATE_KEY_FILE. Checked at boot: a value that does not import as an ES256 key refuses to start; the key itself is never logged.',
            required: false,
            sensitive: true,
            examples: ['-----BEGIN PRIVATE KEY-----\\nMIGTAgEAMBMG...\\n-----END PRIVATE KEY-----'],
        }),
    },

    SPFN_AUTH_APPLE_PRIVATE_KEY_FILE: {
        ...envString({
            description: 'Absolute path of the Sign in with Apple key file (.p8), the file variant of SPFN_AUTH_APPLE_PRIVATE_KEY — set exactly one of the two. A Kubernetes deployment mounts the .p8 from a Secret volume and names its path here, while `spfn secret` manages the PEM variant. The file is read whenever a client secret is minted (about hourly, when the cached one is within 60 s of expiry), so a replaced key file is picked up without a restart, and a file that becomes unreadable or holds an unusable key after boot fails sign-ins (as `provider_error`), not boot. Checked at boot: a relative path, an unreadable file or a key that does not import as ES256 refuses to start.',
            required: false,
            examples: ['/var/run/secrets/apple/AuthKey_XYZ987ABCD.p8'],
        }),
    },

    SPFN_AUTH_APPLE_REDIRECT_URI: {
        ...envString({
            description: 'Apple OAuth callback URL (the Return URL registered on the Services ID). Defaults to {NEXT_PUBLIC_SPFN_APP_URL || SPFN_APP_URL}/_auth/oauth/apple/callback. Apple accepts https Return URLs only, never localhost. The override must stay on the web app origin at this exact path — the CSRF cookie for the callback is host-only and the app rewrites /_auth/:path* to the API, so a callback that lands anywhere else is refused for CSRF. Checked at boot: a value off the web app origin or off the callback path refuses to start, unless SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off.',
            required: false,
            examples: ['https://app.example.com/_auth/oauth/apple/callback'],
        }),
    },

    // ============================================================================
    // Sign in with Apple on Android (native start + callback relay, assetlinks.json)
    // ============================================================================
    SPFN_AUTH_APPLE_RELAY_URLS: {
        ...envString({
            description: 'Comma-separated https App Links that POST /_auth/oauth/apple/native/start may name as its relayUrl. Apple\'s form_post to the Return URL of an Android sign-in is answered with a 303 to that URL carrying id_token, user, error and the app\'s state; the app then posts the id_token to POST /_auth/oauth/apple/native. A start\'s relayUrl must equal one entry exactly. Unset: the native start is refused. Checked at boot: an entry that is not an absolute https URL, or carries userinfo, a query or a fragment, refuses to start, and so does setting this while the Apple web flow (SPFN_AUTH_APPLE_SERVICES_ID, _TEAM_ID, _KEY_ID and one key variable) is not configured.',
            required: false,
            examples: ['https://app.example.com/_auth/apple-relay'],
        }),
    },

    SPFN_AUTH_ANDROID_PACKAGE_NAME: {
        ...envString({
            description: 'The Android app\'s package name (its applicationId), the package_name of the delegate_permission/common.handle_all_urls statement GET /.well-known/assetlinks.json serves. Set together with SPFN_AUTH_ANDROID_CERT_SHA256; with both unset the file is not served (404). Checked at boot: one without the other, or a value that is not a package name, refuses to start.',
            required: false,
            examples: ['com.example.app'],
        }),
    },

    SPFN_AUTH_ANDROID_CERT_SHA256: {
        ...envString({
            description: 'Comma-separated SHA-256 fingerprints (32 colon-separated hex pairs, case-insensitive, served uppercase) of the certificates that sign the Android app — the Play app-signing key from Play Console → App integrity → App signing, never a debug key on a production domain. Listed in configured order as sha256_cert_fingerprints in GET /.well-known/assetlinks.json. Checked at boot: a malformed fingerprint, or one of this and SPFN_AUTH_ANDROID_PACKAGE_NAME without the other, refuses to start.',
            required: false,
            examples: ['14:6D:E9:83:C5:73:06:50:D8:EE:B9:95:2F:34:FC:64:16:A0:83:42:E6:1D:BE:A8:8A:04:96:B2:3F:CF:44:E5'],
        }),
    },

    // ============================================================================
    // Native Social Login (mobile/web id_token verification)
    //
    // 네이티브 SDK가 받은 id_token을 서버가 JWKS로 검증하는 경로 전용 설정.
    // authorization code 교환을 하지 않으므로 client secret이 필요 없다.
    // audience(aud)로 허용할 client id 목록만 지정한다.
    // ============================================================================
    SPFN_AUTH_GOOGLE_NATIVE_CLIENT_IDS: {
        ...envString({
            description: 'Comma-separated Google client IDs accepted as id_token audience for native sign-in (iOS, Android, web). When set, Google native sign-in is enabled. SPFN_AUTH_GOOGLE_CLIENT_ID is also accepted automatically.',
            required: false,
            examples: [
                '123-ios.apps.googleusercontent.com,123-android.apps.googleusercontent.com',
            ],
        }),
    },

    SPFN_AUTH_APPLE_CLIENT_IDS: {
        ...envString({
            description: 'Comma-separated Apple client IDs accepted as id_token audience for native sign-in (iOS bundle ID, web/Android Services ID). When set, Apple native sign-in is enabled. SPFN_AUTH_APPLE_SERVICES_ID is also accepted automatically.',
            required: false,
            examples: [
                'com.example.app,com.example.app.service',
            ],
        }),
    },

    SPFN_AUTH_KAKAO_NATIVE_CLIENT_IDS: {
        ...envString({
            description: 'Comma-separated Kakao app keys accepted as id_token audience for native sign-in (native app key). SPFN_AUTH_KAKAO_CLIENT_ID (REST API key) is also accepted automatically, so native sign-in is available when either variable is set. Requires OpenID Connect to be enabled in the Kakao developer console.',
            required: false,
            examples: [
                'your-kakao-native-app-key',
            ],
        }),
    },

    SPFN_AUTH_NAVER_NATIVE_CLIENT_IDS: {
        ...envString({
            description: 'Comma-separated Naver client IDs accepted as id_token audience for native sign-in. SPFN_AUTH_NAVER_CLIENT_ID is also accepted automatically, and one Naver application has a single client ID covering web and app environments — set this only when the app uses a separate application.',
            required: false,
            examples: [
                'your-naver-app-client-id',
            ],
        }),
    },

    SPFN_AUTH_OAUTH_SUCCESS_URL: {
        ...envString({
            description: 'OAuth callback page URL. This page should use OAuthCallback component to finalize session.',
            required: false,
            default: '/auth/callback',
            examples: [
                '/auth/callback',
                'https://app.example.com/auth/callback',
            ],
        }),
    },

    SPFN_AUTH_OAUTH_ERROR_URL: {
        ...envString({
            description: 'URL to redirect after OAuth error. Placeholders: {reason} the reason code (appended as reason= when absent), {error} the fixed sentence for that reason, {refusalCode} the app\'s signIn.admit refusal code on sign_in_refused (appended as refusalCode= when absent). Never carries provider or request text.',
            required: false,
            default: '/auth/error?error={error}',
            examples: [
                'https://app.example.com/auth/error?error={error}',
                'http://localhost:3000/auth/error?error={error}',
            ],
        }),
    },
});
