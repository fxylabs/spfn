---
title: "Authentication"
description: "Complete guide for setting up and using @spfn/auth - environment variables, middleware, RBAC, OAuth, and session management"
order: 9
available: true
---

# Authentication

`@spfn/auth` provides authentication, authorization, and RBAC for SPFN applications. This guide covers the complete setup process and usage patterns.

## Features

- **Asymmetric JWT** - Client-signed tokens using ES256/RS256
- **Session Management** - HttpOnly cookie sessions with configurable TTL
- **Role-Based Access Control** - Roles, permissions, and middleware guards
- **One-Time Tokens** - Direct API access for file uploads, SSE, streaming
- **OAuth** - Google, Apple, Kakao, Naver, GitHub, Battle.net built in; extensible via a provider registry; a signed-in user can link and unlink a provider identity
- **Second factor** - Optional TOTP or passkey, with a step-up when a new device signs in
- **Registered devices** - A per-device key list, an event when one is added, and a mailed sign-out-everywhere link
- **Session binding** - Opt-in: a web session runs on a short-lived key only a passkey can renew
- **User Management** - Email/phone identity, profiles, invitations
- **Next.js Integration** - Server components, session guards, OAuth callbacks

---

## Setup

Auth setup consists of 6 steps. Follow them in order.

### 1. Install Package

```bash
pnpm add @spfn/auth
```

### 2. Environment Variables

Auth requires environment variables in **two separate files**. This is the most common source of setup issues.

#### `.env.server` (SPFN Backend)

The SPFN server reads these variables. They are **never exposed to the browser**.

```bash
# ── Required ─────────────────────────────────────────────────────────
DATABASE_URL=postgresql://user:pass@localhost:5432/myapp_dev

# Verification token secret (email verification, password reset)
SPFN_AUTH_VERIFICATION_TOKEN_SECRET="generate-a-random-32-char-string"

# Same value as .env.local — the API server unseals the OAuth state the Next.js
# side sealed with it, and encrypts stored provider tokens with it
SPFN_AUTH_SESSION_SECRET="my-super-secret-session-key-at-least-32-chars-long"

# ── Admin Account (at least one method required) ─────────────────────
# JSON format (recommended for multiple accounts)
SPFN_AUTH_ADMIN_ACCOUNTS='[{"email":"admin@example.com","password":"Admin!@34","role":"superadmin"}]'

# ── Optional ─────────────────────────────────────────────────────────
# JWT_SECRET/JWT_EXPIRES_IN apply to the legacy server-signed JWT mode only
SPFN_AUTH_JWT_SECRET=your-jwt-secret        # Default: dev-secret-key-change-in-production
SPFN_AUTH_JWT_EXPIRES_IN=7d                 # Default: 7d
SPFN_AUTH_BCRYPT_SALT_ROUNDS=12             # Default: 12 (native bcrypt, off the event loop)
SPFN_AUTH_SESSION_TTL=7d                    # Default: 7d
SPFN_AUTH_SESSION_TTL_REMEMBER=30d          # Default: 30d — a session whose sign-in posted remember: true

# ── Email Delivery (via @spfn/notification) ──────────────────────────
# @spfn/auth has no mail settings of its own — verification codes and
# invitations go out through @spfn/notification, which owns these names
SPFN_NOTIFICATION_EMAIL_PROVIDER=aws-ses    # Default: aws-ses (also sendgrid, smtp)
SPFN_NOTIFICATION_EMAIL_FROM="noreply@example.com"
AWS_REGION="us-east-1"                      # Default: ap-northeast-2
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...

# ── Google OAuth (optional) ──────────────────────────────────────────
SPFN_AUTH_GOOGLE_CLIENT_ID=123456789-abc.apps.googleusercontent.com
SPFN_AUTH_GOOGLE_CLIENT_SECRET=GOCSPX-...

# OAuth token keyring — required once web OAuth is enabled.
# Comma-separated <keyId>:<base64 32-byte key>; the first key encrypts, the rest decrypt.
SPFN_AUTH_TOKEN_ENCRYPTION_KEYS=v1:<base64-encoded-32-byte-key>
```

Kakao, Naver, GitHub and Battle.net follow the same `SPFN_AUTH_<PROVIDER>_CLIENT_ID` /
`_CLIENT_SECRET` shape (Battle.net adds `SPFN_AUTH_BATTLENET_REGION=cn` for the China host); see the [`@spfn/auth` README env table](../../packages/auth/README.md#which-environment-variables-do-i-need)
for the full list including native (mobile `id_token`) sign-in.

#### `.env.local` (Next.js Frontend)

Next.js reads these variables. `SPFN_AUTH_SESSION_SECRET` is **required** for cookie-based session management in Server Components.

```bash
# ── Required ─────────────────────────────────────────────────────────
# No DATABASE_URL here: the Next.js process never talks to the database.
SPFN_API_URL=http://localhost:8790

# Session secret (minimum 32 characters, AES-256 encryption)
# This MUST be set for Next.js session cookies to work
SPFN_AUTH_SESSION_SECRET="my-super-secret-session-key-at-least-32-chars-long"

# ── Optional ─────────────────────────────────────────────────────────
SPFN_AUTH_SESSION_TTL=7d
SPFN_AUTH_SESSION_TTL_REMEMBER=30d
SPFN_AUTH_COOKIE_SECURE=false   # Override cookie Secure flag (default: true in production)
SPFN_AUTH_CSRF=enforce          # off | warn | enforce (unset = warn); see CSRF Protection
SPFN_AUTH_GUARD_TIMEOUT=3000    # ms the guards' session lookup may take (unset = the client's 120 s); see Server Component Guards
```

> **Why two files?**
>
> SPFN runs as a separate backend process (`.env.server`), while Next.js is the frontend (`.env.local`). `SPFN_AUTH_SESSION_SECRET` must hold **the same value in both** — Next.js seals and reads the encrypted session cookie with it, and the API server unseals the OAuth `state` that Next.js sealed (and encrypts stored provider tokens) with it. Different values on the two sides break the OAuth callback.

### 3. Create the Tables

```bash
# Development: apply the auth migrations, then the app's own schema
pnpm spfn db push

# Migration-based deployment: generate the app's migration files, then apply
# them together with the auth migrations
pnpm spfn db generate
pnpm spfn db migrate
```

This creates the `spfn_auth` schema with tables: `users`, `user_profiles`, `user_public_keys`, `user_social_accounts`, `verification_codes`, `account_exists_notices`, `user_invitations`, `roles`, `permissions`, `role_permissions`, `user_permissions`, `user_settings`, `account_deletion_requests`, `auth_metadata`.

### 4. Register Lifecycle in `server.config.ts`

```typescript
// src/server/server.config.ts
import { defineServerConfig } from '@spfn/core/server';
import { createAuthLifecycle } from '@spfn/auth/server';
import { appRouter } from './router';

export default defineServerConfig()
    .port(8790)
    .routes(appRouter)
    .lifecycle(createAuthLifecycle())  // Creates admin accounts, initializes RBAC + one-time tokens
    .build();
```

`createAuthLifecycle()` resolves the account-deletion config immediately, then on the
server's `afterInfrastructure` step (once the database is ready):
- Initializes built-in roles and permissions, plus any you passed in
- Creates admin accounts from `SPFN_AUTH_ADMIN_ACCOUNTS` (or the CSV/single-account variants)
- Initializes the one-time token manager

Environment variables are not checked here. Each `SPFN_AUTH_*` value is validated the
first time it is read, against the schema in `@spfn/auth/config`.

`createAuthLifecycle({ channels })` chooses which channels the app offers — `signup`,
`passwordReset`, `deviceCode`, `deviceLink`, `passkeyLogin`, `invitations`, `selfDeletion`. Every key
is optional: state only what you change. The four 0.3 channels — `signup`, `passwordReset`,
`deviceCode`, `deviceLink` — are on unless stated `false`; `passkeyLogin`, `invitations`,
`selfDeletion` and every channel a later release adds are off unless stated `true`, so an upgrade
never opens a way into an account. A channel that is off
answers 404 `CHANNEL_DISABLED` (`ChannelDisabledError`, `details.channel`) on every one of its routes,
before the route's rate limit — after the global `auth` middleware, so a signed-in route still answers
an anonymous caller 401. A later `createAuthLifecycle()` without `channels` does not reopen one, and
two whose channels resolve differently — a channel left out takes its default — refuse boot. `signup: false` also
refuses the account a first social sign-in would create (`SignupDisabledError`, 403
`SIGNUP_DISABLED`, `reason=signup_disabled`). `invitations` covers all seven invitation
routes, acceptance and the public `GET /_auth/invitations/:token` included; while it is off, pending
invitations stay pending until your code settles them with `cancelInvitation` / `deleteInvitation`.
`selfDeletion` covers `POST /_auth/deletion/request` only — `deletion/cancel` and the
`account_deletion` code stay on, since a pending deletion blocks every sign-in — and
`deletion.allowSelfImmediate: true` refuses boot unless `channels.selfDeletion: true` is stated. Service functions are not affected. A sign-in page
reads which channels are on from the public `GET /_auth/channels` (`authApi.getAuthChannels`) —
`{ signup, passwordReset, deviceCode, deviceLink, passkeyLogin, invitations, selfDeletion }`, one
boolean each — and draws no
button that would answer 404. See
[Which sign-in channels exist](../../packages/auth/README.md#which-sign-in-channels-exist-channels).

`createAuthLifecycle({ secondFactor })` is the app's second-factor policy: `required` (default
`false`), `methods` (default `['totp', 'passkey']`) and `recoveryCodes` (default `true`). Omitted,
nothing changes. With `required: true` an account with no listed factor signs in to a session that
can only enrol one — its `LoginResult` carries `secondFactorEnrolmentRequired: true`, and every
other route, the app's included, answers 403 `SECOND_FACTOR_ENROLMENT_REQUIRED` until it enrols, on
the same session — the principal of any auth profile included. An account that holds nothing enrols
on first use (a passkey registered in that state with user verification is marked as the factor at
once, and opens the device's step-up window, so a password change right after needs no
`mfa/step-up`); one that already
holds a passkey or a TOTP proves it with `mfa/step-up` first, or its enrolment calls answer 403
`STEP_UP_REQUIRED`. An unlisted method's routes answer 404 `SECOND_FACTOR_METHOD_DISABLED`, and
removing the last listed factor is 409 `SECOND_FACTOR_REQUIRED` (`resetSecondFactorService(userId)` is the
operator's re-issue path). Boot is refused for `methods: []`, for `required` beside `deviceCode` or
`deviceLink`, and for two lifecycles stating different policies. A passkey sign-in with user
verification needs no second factor while `'passkey'` is listed. `required` means a factor on a new
device, not the password on every sign-in: social sign-in, a password reset and a recovery code each
get in without the password. An app that wants the password and the passkey whenever a person signs
in on a device that is not already signed in leaves `channels.passkeyLogin` off, closes
`channels.passwordReset`, sets `recoveryCodes: false` and enables no social provider for sign-in. It
does not cover a still-signed-in browser signing in again (the password alone), a bound session's
renewal (the passkey alone), or an account that has not enrolled yet (the password, then enrolment)
— see
[the recipe](../../packages/auth/README.md#what-required-means--and-password-plus-passkey-on-a-device-not-signed-in).

`createAuthLifecycle({ signIn: { admit, settled } })` is the app's sign-in guard. `admit(attempt)`
answers `{ refuse: { code } }` to refuse a sign-in — the client gets 403 `SignInRefusedError` with
`details.code`, the web OAuth flow `reason=sign_in_refused` — and is asked under the account lock
where every sign-in channel writes its key, and at `mfa/verify`; a password sign-in,
`deletion/cancel` and `mfa/verify` also ask it before the credential is checked, and a refused account
is compared against a dummy hash and refused whatever the password was. `settled(outcome)` is told
`challenged` at a 202, `succeeded` once a session exists, and `failed` with a closed `reason` for
every attempt that names an account or a credential, refusals included; a failure is committed in a
transaction of its own before the 401 or 403. `accountDisabled` and `pendingDeletion` are told only
for the right password, so a counter, a delay or any answer derived from `settled` must treat them
exactly as `credential` — count failures by `stage`, never by reason; they exist to tell the owner,
out of band. Each runs in a transaction of the package's, holding
the account lock — except `admit`'s first call on `password`, `deletion-cancel` and `mfa/verify`,
before the credential is compared, which runs in none — and app repositories extending
`BaseRepository` join it; keep them to fast database work, lock no second account, and expect a
second run on an OAuth sign-in that lost a race. Renewal and key rotation are never asked. Omitted,
nothing changes; two lifecycles stating different functions refuse boot. See
[The sign-in guard](../../packages/auth/README.md#the-sign-in-guard-signin).

`createAuthLifecycle({ passwordChange: { admit, changed } })` is the app's seat inside a password
change — the one place its own step can run for an account that must change its password, whose
session reaches no app route. Both run in the transaction that writes the new password, under the
account lock, on `PUT /_auth/password` (`channel: 'change'`) and on a completed reset link
(`'reset'`), the two paths that clear `passwordChangeRequired`; `required` says whether this change
answers it. `admit` runs before anything is written and refuses with `{ refuse: { code } }` — 403
`PasswordChangeRefusedError` with `details.code`, the old password and the flag kept; `changed` runs
once the change is written, and a throw from either rolls it back as 500
`PasswordChangeHookFailedError`. App repositories extending `BaseRepository` join the transaction;
database work only, no `requiresNew` transaction. `auth.password.changed` (`userId`, `required`)
fires after a change commits. Registration, invitation acceptance and seeding create an account and
are not asked. See
[The password-change guard](../../packages/auth/README.md#the-password-change-guard-passwordchange).

### 5. Register Router and Middleware in `router.ts`

This is the **critical step** that most setups miss. You need three things:

1. Register `authRouter` via `.packages()` — exposes auth endpoints (`/_auth/*`)
2. Apply `authenticate` middleware via `.use()` — protects all routes globally
3. Use `.skip(['auth'])` on public routes — exempts specific routes from auth

```typescript
// src/server/router.ts
import { defineRouter } from '@spfn/core/route';
import { authRouter, authenticate } from '@spfn/auth/server';
import { getStatus } from './routes/status';
import { listProducts, getProduct } from './routes/products';
import { createOrder } from './routes/orders';

export const appRouter = defineRouter({
    getStatus,
    listProducts,
    getProduct,
    createOrder,
})
.packages([authRouter])    // ← Auth routes: /_auth/login, /_auth/session, etc.
.use([authenticate]);      // ← Global auth middleware on ALL routes

export type AppRouter = typeof appRouter;
```

> **Mount `authRouter` with `.packages()`.** As a plain entry (`defineRouter({ auth: authRouter })`) it registers and serves the same `/_auth/*` paths, but its routes become the app's own to `AppRouter` and the generated route map. Either way, registration refuses a middleware declaring `skips` at or above it — `authRouter.use([...])` included — see "One Router per Kind of Caller" below.

#### Skipping Auth for Public Routes

Routes that don't require authentication must explicitly skip the global `authenticate` middleware:

```typescript
// src/server/routes/status.ts
import { route } from '@spfn/core/route';

export const getStatus = route.get('/status')
    .skip(['auth'])  // ← Public route, no auth required
    .handler(async (c) =>
    {
        return { status: 'ok' };
    });
```

```typescript
// src/server/routes/products.ts
import { route } from '@spfn/core/route';

// Public: anyone can browse products
export const listProducts = route.get('/products')
    .skip(['auth'])
    .handler(async (c) =>
    {
        // ...
    });

// Protected: only authenticated users can create orders (no .skip needed)
export const createOrder = route.post('/orders')
    .handler(async (c) =>
    {
        const auth = c.raw.get('auth');  // AuthContext is available
        // ...
    });
```

#### One Router per Kind of Caller

A route inherits the server-level middleware and the `.use()` of every router it sits in, outer to inner. A middleware that stands in for `authenticate` declares `skips: ['auth']` (`optionalAuth`, `machineAuth`, `signedTokenAuth(...)`, `oneTimeTokenAuth`, …), and that declaration works on a nested router's `.use()` as it does on a route's: every route below the router runs the replacement instead of the inherited `auth`, and no route writes a skip.

```typescript
import { machineAuth } from '@spfn/auth/server';

const machineRouter = defineRouter({ ingest, report })
    .use([machineAuth]);   // ← these routes authenticate a machine token, not a session

export const appRouter = defineRouter({
    machine: machineRouter,
    getStatus,
    createOrder,
})
.packages([authRouter])
.use([authenticate]);      // ← every other route still requires sign-in
```

- A route under `machineRouter` that `.skip(['machineAuth'])`s gets the inherited `auth` back.
- **`optionalAuth` on a router makes every route in that subtree accept anonymous callers.**
- Registration refuses a middleware declaring `skips` at or above `authRouter` — in `authRouter.use([...])` itself, on the router that mounts it with `.packages([...])`, one enclosing that, or one holding it as a plain entry (`defineRouter({ auth: authRouter }).use([optionalAuth])`): the `/_auth/*` routes rely on the inherited `auth`. Keep `.packages([authRouter])` on a router with no skipper, as above.

### 6. Configure Next.js Interceptor

The Next.js interceptor handles session cookies, JWT signing, and public key encryption automatically. Without it, login/register/key-rotation will not work.

```typescript
// app/api/rpc/[routeName]/route.ts
import '@spfn/auth/nextjs/api';  // ← Register auth interceptor (side-effect import)
import { appRouter } from '@/server/router';
import { createRpcProxy } from '@spfn/core/nextjs/server';

export const { GET, POST } = createRpcProxy({ router: appRouter });
```

The `import '@spfn/auth/nextjs/api'` line must come **before** `createRpcProxy`. It automatically:
- Injects `publicKey`, `keyId`, `fingerprint`, `algorithm` on `register`, `login`, `rotateKey` calls
- Manages session cookies (HttpOnly, encrypted)
- Handles key generation and storage

#### API Client

Your API client works as-is — no auth-specific registration needed:

```typescript
// src/lib/api-client.ts
import { createApi } from '@spfn/core/nextjs';
import type { AppRouter } from '@/server/router';

export const api = createApi<AppRouter>();
```

Auth routes (`/_auth/*`) are included in `AppRouter` because `authRouter` is registered via `.packages()`. The built-in `authApi` from `@spfn/auth` is also available if you prefer a dedicated client:

```typescript
import { authApi } from '@spfn/auth';

const session = await authApi.getAuthSession.call({});
```

---

## Middleware

`@spfn/auth` provides middleware for authentication and access control.

### authenticate

Global JWT verification middleware. Extracts the token from the `Authorization` header, verifies the signature against stored public keys, and attaches `AuthContext` to the request context.

Already configured in [Step 5](#5-register-router-and-middleware-in-routerts). Available on all routes that don't `.skip(['auth'])`.

### optionalAuth

For routes that work for both authenticated and unauthenticated users. Automatically skips the global `authenticate` middleware — no `.skip(['auth'])` needed.

```typescript
import { route } from '@spfn/core/route';
import { optionalAuth, getOptionalAuth } from '@spfn/auth/server';

export const getProducts = route.get('/products')
    .use([optionalAuth])  // ← No .skip(['auth']) needed, auto-skips
    .handler(async (c) =>
    {
        const auth = getOptionalAuth(c);  // AuthContext | undefined

        if (auth)
        {
            return getPersonalizedProducts(auth.userId);
        }

        return getPublicProducts();
    });
```

### requireRole

Restrict a route to users with specific roles. OR condition — user must have at least one of the specified roles.

```typescript
import { route } from '@spfn/core/route';
import { authenticate, requireRole } from '@spfn/auth/server';

export const deleteUser = route.delete('/admin/users/:id')
    .use([authenticate, requireRole('admin', 'superadmin')])
    .handler(async (c) =>
    {
        // Only admin or superadmin can reach here
    });
```

### requirePermissions

Restrict a route to users with specific permissions. AND condition — user must have **all** specified permissions.

```typescript
import { route } from '@spfn/core/route';
import { authenticate, requirePermissions } from '@spfn/auth/server';

export const publishPost = route.post('/posts/:id/publish')
    .use([authenticate, requirePermissions('post:publish', 'post:edit')])
    .handler(async (c) =>
    {
        // User must have BOTH post:publish AND post:edit
    });
```

### requireAnyPermission

OR condition — user must have **at least one** of the specified permissions.

```typescript
import { route } from '@spfn/core/route';
import { authenticate, requireAnyPermission } from '@spfn/auth/server';

export const viewContent = route.get('/content/:id')
    .use([authenticate, requireAnyPermission('content:read', 'admin:access')])
    .handler(async (c) =>
    {
        // User needs content:read OR admin:access
    });
```

### roleGuard

Combined allow/deny logic. Deny is evaluated first.

```typescript
import { route } from '@spfn/core/route';
import { authenticate, roleGuard } from '@spfn/auth/server';

export const moderateContent = route.post('/content/:id/moderate')
    .use([authenticate, roleGuard({ allow: ['admin', 'moderator'], deny: ['banned'] })])
    .handler(async (c) =>
    {
        // Allowed for admin/moderator, but never for banned users
    });
```

---

## One-Time Token

For operations that bypass the RPC proxy — streaming, large file uploads, SSE, or any direct backend API call — SPFN provides a one-time token system. Authenticated users request a short-lived token via RPC, then use it to call the backend directly.

### Flow

```
1. Client → RPC → POST /_auth/tokens (authenticated) → { token, expiresAt }
2. Client → Direct → POST /files/upload?token=xxx    (file upload)
   Client → Direct → GET /events/stream?token=xxx     (SSE streaming)
3. Backend → oneTimeTokenAuth middleware → consume → admitPrincipal → AuthContext
```

A token is bound to the device key that issued it. It is admitted only while that key is live
and the account is active (`admitPrincipal`), so a logout, a sign-out-everywhere, a password
change or a suspension refuses every token the key issued and closes the streams opened with
them. The `AuthContext` it produces carries the issuing key as `keyId`.

### Server Setup

One-time tokens are initialized automatically by `createAuthLifecycle()`. Optionally configure TTL:

```typescript
// server.config.ts
.lifecycle(createAuthLifecycle({
    oneTimeToken: { ttl: 60000 },  // 60 seconds (default: 30s)
}))
```

### oneTimeTokenAuth Middleware

Use `oneTimeTokenAuth` on routes that accept one-time tokens instead of JWT. It automatically skips the global `authenticate` middleware and injects the same `AuthContext`.

Token is extracted from `?token=xxx` query parameter or `Authorization: OTT xxx` header.

```typescript
import { route } from '@spfn/core/route';
import { oneTimeTokenAuth, getAuth } from '@spfn/auth/server';

export const uploadFile = route.post('/files/upload')
    .use([oneTimeTokenAuth])  // Auto-skips 'auth', injects AuthContext
    .handler(async (c) =>
    {
        const { userId } = getAuth(c);
        // handle upload...
    });
```

### Client Usage

```typescript
import { authApi } from '@spfn/auth';

// 1. Issue token (via RPC, requires authentication)
const { token } = await authApi.issueOneTimeToken.call({});

// 2. Direct API call with token
await fetch(`${SPFN_API_URL}/files/upload?token=${token}`, {
    method: 'POST',
    body: formData,
});
```

### SSE Integration

Share the auth package's token manager with the SSE system to use a single token pool:

```typescript
// server.config.ts
import { getOneTimeTokenManager } from '@spfn/auth/server';

export default defineServerConfig()
    .lifecycle(createAuthLifecycle())
    .events(eventRouter, {
        auth: {
            enabled: true,
            tokenManager: () => getOneTimeTokenManager(),  // Lazy — resolved at server start
        },
    })
    .build();
```

> **Why a function?** `getOneTimeTokenManager()` requires `createAuthLifecycle()` to run first (during `afterInfrastructure`). At module load time the manager doesn't exist yet. A lazy resolver `() => getOneTimeTokenManager()` defers the call to server startup, when the manager is ready.

**Who may subscribe.** The stream request carries the token's subject, not an `AuthContext`. Beside the router-wide `authorize` hook, an event can declare its own rule with `.canSubscribe(({ subject, principal, request }) => …)`, fed by `auth.resolvePrincipal(subject, request)` (called once per connection), and `event.revoke(subject)` / `event.grant(subject)` change an open connection when membership changes. See [SSE authentication — Per-event permission](../../packages/core/src/event/README.md#per-event-permission-cansubscribe-filter-initial-grant--revoke).

### API Endpoint

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/_auth/tokens` | POST | Required | Issue a one-time token |

Response:
```json
{ "token": "a1b2c3...", "expiresAt": "2026-03-12T12:00:30.000Z" }
```

---

## Auth Context

When a request passes through `authenticate` middleware (or `oneTimeTokenAuth`), an `AuthContext` object is attached to the request context.

### getAuth

Returns the `AuthContext` that `authenticate` (or `oneTimeTokenAuth`) put on the request.
It does not authenticate anything itself — on a route that skipped auth it returns
`undefined`, so only call it where an auth middleware ran.

```typescript
import { getAuth } from '@spfn/auth/server';

export const getProfile = route.get('/me')
    .handler(async (c) =>
    {
        const auth = getAuth(c);

        // auth.userId   - User ID (string)
        // auth.user     - Full User entity
        // auth.keyId    - Current public key ID
        // auth.role     - User's role name (string | null)
        // auth.locale   - User's locale

        return { userId: auth.userId, role: auth.role };
    });
```

### getOptionalAuth

Returns `AuthContext | undefined`. Use with `optionalAuth` middleware.

```typescript
import { getOptionalAuth } from '@spfn/auth/server';

export const getProducts = route.get('/products')
    .use([optionalAuth])
    .handler(async (c) =>
    {
        const auth = getOptionalAuth(c);
        const userId = auth?.userId;
        // ...
    });
```

### getUser

Shortcut for `getAuth(c).user` — the full User entity. Same rule as `getAuth`: only use it
on a route an auth middleware guards.

```typescript
import { getUser } from '@spfn/auth/server';

export const getMyEmail = route.get('/me/email')
    .handler(async (c) =>
    {
        const user = getUser(c);
        return { email: user.email };
    });
```

---

## RBAC

### Built-in Roles

Auth creates three built-in roles on startup:

| Role | Priority | Description |
|------|----------|-------------|
| `superadmin` | 100 | Full system access and RBAC management |
| `admin` | 80 | User management and organization administration |
| `user` | 10 | Default role with basic permissions |

### Custom Roles and Permissions

Pass custom roles and permissions to `createAuthLifecycle()`:

```typescript
// src/server/server.config.ts
import { defineServerConfig } from '@spfn/core/server';
import { createAuthLifecycle } from '@spfn/auth/server';

export default defineServerConfig()
    .port(8790)
    .routes(appRouter)
    .lifecycle(createAuthLifecycle({
        roles: [
            { name: 'moderator', displayName: 'Moderator', priority: 30 },
            { name: 'editor', displayName: 'Editor', priority: 20 },
        ],
        permissions: [
            { name: 'post:publish', displayName: 'Publish Posts', category: 'content' },
            { name: 'post:edit', displayName: 'Edit Posts', category: 'content' },
            { name: 'user:invite', displayName: 'Invite Users', category: 'admin' },
            { name: 'user:delete', displayName: 'Delete Users', category: 'admin' },
        ],
        rolePermissions: {
            moderator: ['post:publish', 'post:edit'],
            editor: ['post:edit'],
            admin: ['post:publish', 'post:edit', 'user:invite', 'user:delete'],
        },
    }))
    .build();
```

The configuration owns the role→permission mappings it declares: every boot makes them exactly
what it says, so a permission removed from `rolePermissions` leaves the role, and the role service
cannot remove one (409 — remove it from the configuration). Mappings added at runtime with
`addPermissionToRole` / `setRolePermissions` are the operator's and boot leaves them alone. The
same holds for the roles it declares: every boot restores their display name, description and
priority, and the admin API cannot change those or delete the role (409); only `isActive` is the
operator's. Deleting a role never deletes an account: a role still held, or promised by a pending
invitation, answers 409 until it is reassigned. See "Who owns a role" and "Who owns a mapping" in
the `@spfn/auth` README.

A role's `priority` decides who may give or take it: a caller changes only roles ranked strictly
below their own — the role given and the role the person holds now — so an admin (80) can give
`editor` (20) but not `admin`, and only a superadmin creates or demotes an admin. The same rule
binds changing what a role is: a caller creates or re-ranks a role only below their own priority,
edits, deactivates or deletes only a role they outrank, and attaches or grants only permissions
they hold. A deactivated role (`updateRole(callerId, id, { isActive: false })`) confers nothing
until it is reactivated.

### Checking Roles/Permissions in Handlers

For middleware-based checks, use `requireRole` or `requirePermissions` (see [Middleware](#middleware)). For inline checks within handlers:

```typescript
import { getAuth, hasPermission, hasRole } from '@spfn/auth/server';

export const updatePost = route.put('/posts/:id')
    .handler(async (c) =>
    {
        const auth = getAuth(c);

        if (await hasRole(auth.userId, 'superadmin'))
        {
            // Superadmin can edit any post
        }

        if (await hasPermission(auth.userId, 'post:edit'))
        {
            // User has post:edit permission
        }
    });
```

### Admin Routes

Admin endpoints for managing roles are available at `/_auth/admin/*`. Writes to the role
catalogue are `superadmin`-only; reading roles and reassigning a user's role also accept `admin`:

| Route | Method | Role | Purpose |
|-------|--------|------|---------|
| `/_auth/admin/roles` | GET | `admin` or `superadmin` | List all roles |
| `/_auth/admin/roles` | POST | `superadmin` | Create role |
| `/_auth/admin/roles/:id` | PATCH | `superadmin` | Update role |
| `/_auth/admin/roles/:id` | DELETE | `superadmin` | Delete role |
| `/_auth/admin/users/:userId/role` | PATCH | `admin` or `superadmin` | Change user role |

---

## Per-Person Settings and Profile Fields

Settings are how a person uses the app — language, timezone, a notification digest. Profile
fields are who they are beyond the basic columns — a department, a GitHub handle. Declare both on
the lifecycle, beside roles:

```typescript
import { defineUserSettings, defineProfileFields } from '@spfn/auth/server';
import { Type } from '@sinclair/typebox';

export const USER_SETTINGS = defineUserSettings([
    {
        key: 'notifications.digest',
        schema: Type.Union([Type.Literal('daily'), Type.Literal('weekly'), Type.Literal('off')]),
        default: 'daily',
    },
]);

export const PROFILE_FIELDS = defineProfileFields([
    { key: 'department', schema: Type.String({ maxLength: 80 }) },
]);

createAuthLifecycle({ userSettings: USER_SETTINGS, profileFields: PROFILE_FIELDS });
```

Read and write settings on the server with `getUserSetting`, `setUserSetting`,
`listUserSettings` and `resetUserSetting` (or the typed `USER_SETTINGS.get/set/list`); from a
client with `authApi.listSettings`, `getSetting`, `setSetting` and `resetSetting`, which act on the
signed-in person only. An undeclared key is a 404, a value failing its schema a 400, and writing
the default deletes the stored row, so a new default reaches everyone who never chose.

- **Built-in keys.** `locale` (`string | null`, default `null` — "never chose") and `timezone`
  (an IANA zone, default `'UTC'`). They exist without any declaration, and they are what
  `getLocale(c)` and `getChosenLocale(c)` read.
- **Nothing is deleted at boot.** A stored key no declaration names is reported once in the log
  and kept; a stored value that no longer passes its schema reads as the default.
- **Profile fields make `metadata` strict.** With `profileFields`, a profile PATCH merges
  `metadata` key by key and refuses undeclared keys; without it, `metadata` stays free-form and is
  replaced wholesale, as before.

Upgrading an app that kept its own settings table, or put preferences in `metadata`: see
"Migration — settings own locale and timezone" in the `@spfn/auth` README.

---

## Account Deletion & Recovery

Grace-period deletion with in-window recovery: `users.deletion` moves `none → pending → deleted`
(anonymize) or the row is removed (hard-delete), with a `cancel` step back to none at any point
before the purge runs. The account's status (`active | inactive | suspended`) is a separate fact
none of these steps writes: a suspended account stays suspended through a deletion request and
its cancellation. Full config (`gracePeriodDays`, `purgeStrategy`, `allowSelfImmediate`, `onBeforePurge`,
notifications) and the purge job registration caveat live in the package README — see
[`packages/auth/README.md#account-deletion--recovery`](../../packages/auth/README.md#account-deletion--recovery).

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/_auth/deletion/request` | POST | Required | Request deletion — step-up for an account with a second factor (403 `STEP_UP_REQUIRED`), and recent authentication or the `password` (403 `RECENT_AUTH_REQUIRED`). 404 `CHANNEL_DISABLED` unless `channels.selfDeletion: true` is stated |
| `/_auth/deletion/cancel` | POST | Public | Cancel a pending deletion with the password or a one-time code (`purpose: 'account_deletion'`) to the account's e-mail or phone — sessions were revoked at request time |

```typescript
// Request (client already holds a valid session)
await authApi.requestAccountDeletion.call({ body: { password } });
// -> { purgeScheduledAt: '2026-08-08T00:00:00.000Z' }

// A password login to an account pending deletion answers InvalidCredentialsError, exactly as a
// wrong password does (#364): the response must not tell a caller the password was right. Tell the
// owner the purge date and how to cancel out of band, from the sign-in guard's `settled` (the
// package README has the recipe). Passkey and OAuth sign-in still answer
// AccountPendingDeletionError with details.purgeScheduledAt.

// Cancel (no Bearer token — the account's sessions were revoked on request):
// the password, or a single-use code token for the account's e-mail or phone
await authApi.cancelAccountDeletion.call({ body: { email, password } });
await authApi.cancelAccountDeletion.call({ body: { email, verificationToken } });
```

The purge job (`authJobRouter` from `@spfn/auth/server`) must be registered explicitly with
`.jobs(authJobRouter)` — it is not wired up by `createAuthLifecycle()` automatically.

---

## OAuth

### Configuration

Set Google OAuth environment variables in `.env.server`:

```bash
SPFN_AUTH_GOOGLE_CLIENT_ID=123456789-abc.apps.googleusercontent.com
SPFN_AUTH_GOOGLE_CLIENT_SECRET=GOCSPX-...

# Optional
SPFN_AUTH_GOOGLE_SCOPES=email,profile               # Default: email,profile
SPFN_AUTH_OAUTH_SUCCESS_URL=/auth/callback           # Default: /auth/callback
SPFN_AUTH_OAUTH_ERROR_URL=/auth/error?error={error}  # Default: /auth/error?error={error}; {reason} and {refusalCode} optional (else appended as reason= / refusalCode=)
SPFN_AUTH_GOOGLE_REDIRECT_URI=                       # Default: {NEXT_PUBLIC_SPFN_APP_URL||SPFN_APP_URL}/_auth/oauth/google/callback (an override is checked at boot)
```

OAuth routes are **automatically enabled** when `SPFN_AUTH_GOOGLE_CLIENT_ID` is set.

### Callback origin & required rewrite

The OAuth CSRF cookie is set on the **web app host** by the Next.js interceptor, so the
provider callback must return to that same origin — the redirect URI defaults to the app URL,
not the API URL. The app must forward `/_auth/*` to the API with a rewrite (without it the
callback 404s, including in local dev):

```javascript
// next.config.js
const nextConfig = {
    async rewrites()
    {
        return [
            {
                source: '/_auth/:path*',
                destination: `${process.env.SPFN_API_URL}/_auth/:path*`,
            },
        ];
    },
};
```

Register the web app host callback URL in the Google console (e.g.
`https://app.example.com/_auth/oauth/google/callback`). An explicit
`SPFN_AUTH_<PROVIDER>_REDIRECT_URI` is checked when the server boots: a value off the web app
origin, or off `/_auth/oauth/<provider>/callback`, refuses to start rather than failing later
as a CSRF refusal on the callback.

If you use the direct `POST /_auth/oauth/start` flow (no Next.js interceptor), set
`SPFN_AUTH_GOOGLE_REDIRECT_URI` to the API host callback instead — that flow sets its CSRF
cookie on the API host — **and** set `SPFN_AUTH_OAUTH_CALLBACK_ORIGIN_CHECK=off`, which is the
only value that disables the boot check.

### OAuth Flow

```
1. Browser → /_auth/oauth/google?state=…  → Redirect to Google consent screen
2. Google  → /_auth/oauth/google/callback → Server validates, creates/links account
3. Server  → /auth/callback?userId=…&keyId=…&returnUrl=…&isNewUser=…
4. Next.js → OAuthCallback component      → Finalizes session, redirects to returnUrl
```

If the account has a [second factor](#second-factor-mfa) and this browser is a device it has
never seen, step 3 carries `?mfaChallenge=…` instead of `userId` (the `keyId` rides along), and
no session exists until that challenge is spent. `OAuthCallback` posts it to `/_auth/oauth/finalize`,
which answers 202 and hands it back for your confirm screen. `createOAuthCallbackHandler` redirects
to the confirm page with `?challenge=`, `?keyId=` and `?returnUrl=`; a custom page posts
`{ mfaChallenge, keyId }`. One that posts `{ mfaChallenge }` only still works — the proxy then uses
the most recent start's pending cookie — but with two sign-ins in flight only the `keyId` names the
right one.

A repeated finalize — a reload of the callback page after step 4 — is answered with success and
never ends a session: with the pending cookie gone and the browser's session already on the key
being finalized, the proxy passes the 200 through and the finalize rule writes no cookie; the
ordinary renewal still applies, so a session within a day of expiry is re-sealed on that 200 for
the same key. A finalize the proxy refuses answers 401 and leaves the existing session in place;
only a 401 from the backend itself signs the browser out. `OAuthCallback` also sends the CSRF
header when the browser holds the CSRF cookie, so signing in again under
`SPFN_AUTH_CSRF=enforce` is not refused.

The `state` in step 1 is produced by the Next.js interceptor (it generates the key pair and
seals it into the state), so start the flow through `authApi.getGoogleOAuthUrl` rather than
linking to `/_auth/oauth/google` directly.

### Several sign-ins at once

Each start writes its own pending and CSRF cookie, named `<base>.<issuedAt>.<id>` — `<base>` is
the old fixed name with its `SPFN_PORT` suffix (`spfn_oauth_pending_3790`, `spfn_oauth_csrf_3790`),
`<issuedAt>` the start time in seconds (base-36), `<id>` the first 16 hex characters of SHA-256 over
the start's key id. Two tabs can therefore both finish, in either order. At most five starts live
in one browser; a sixth expires the oldest one's cookies (its callback then finds none of its
cookies and is refused with `reason=no_cookie`). The callback and the finalize each read and expire only their own start's
cookies, and a refused callback expires nothing.

`sessionCookieNames().oauthPendingPrefix` is the prefix every in-flight start's pending cookie
begins with; `oauthPending` still names the legacy fixed cookie. `getPendingSession(keyId?)` returns
that start's pending session, or the most recent start's when called without a key id;
`clearPendingSession()` clears all of them.

**Upgrading:** a sign-in started before the upgrade still finishes — the callback and the finalize
fall back to the legacy fixed-name cookies and expire them after use. An app that read the pending
cookie by its exact name should match on `oauthPendingPrefix` instead.

In a split deployment, upgrade the **backend first**: a proxy on this version with a backend on an
older one fails every OAuth sign-in until the backend catches up, because the old callback does not
know the per-start names. After a rollback, a sign-in that was in flight shows a state validation
error, and a retry works.

### Error page reasons

Every redirect to `SPFN_AUTH_OAUTH_ERROR_URL` carries `reason=<code>` and `error`, the fixed English
sentence for that code (`OAUTH_ERROR_MESSAGES[reason]`). **Render the page by `reason`, never by the
`error` on its own URL:** anyone can put `?error=` on a link to your page, and a page that renders it
shows whatever that link said. The codes are the closed union `OAuthErrorReason`:

| `reason` | cause |
|---|---|
| `cancelled` | the person declined at the provider (`error=access_denied`) |
| `expired` | the sign-in took longer than ten minutes |
| `invalid_state` | the sign-in cannot be confirmed as started in this browser (state tampered, nonce cookie different, provider mismatch, pending cookie unreadable or for another key) |
| `no_cookie` | the browser kept none of the cookies the start set — it keeps no cookies for the site, or the sign-in began in another browser |
| `provider_error` | any other provider error, or the token exchange / user-info call failed |
| `account_unavailable` | the account is disabled or gone |
| `pending_deletion` | the account is within its deletion grace period; cancelling the deletion (`POST /_auth/deletion/cancel`) with the account's email or phone plus its password or a verification token sent there lets it sign in — an account with neither an email nor a phone (a provider sign-in that stored no email) has no cancel path yet (#489, gitea#519) |
| `email_unverified` | a first sign-in reported an existing account's email that the provider did not verify (`oauthEmailMatch` unset or `'attach'`); verify it with the provider, or sign in and link the provider from settings (#489) |
| `link_only` | the app made this provider link-only (#157) |
| `email_in_use` | a first sign-in reported an existing account's email and the app set `oauthEmailMatch: 'reject'`, or `'attach'` found that email on several accounts stored in different cases (#156) |
| `signup_disabled` | a first sign-in would have created an account and the app set `channels.signup: false` (#308) |
| `provider_already_linked` | a first sign-in matched an account by email that already holds another identity of the same provider — an account holds one per provider |
| `sign_in_contended` | a concurrent sign-in or sign-up committed the same identity or address first, and running this one again did not settle it — signing in again does |
| `sign_in_refused` | the app refused the sign-in in its `signIn.admit` (#361); the redirect carries the app's refusal code as `refusalCode` |
| `failed` | anything else |

A refused sign-in writes nothing — no account, social row, key, stored token or event: the callback
asks the provider first, does every write in one transaction, and redirects only after it rolled back.

The `error` text is never a provider's, a library's, a typed error's or your `admit`'s message (#489).
On `sign_in_refused` the `code` your `admit` refused with travels as `refusalCode` — a key for your
page to look its own copy up by; a reader drops a refusal code beside another reason or outside the
`admit` code shape. It is not called `code`: this guide once recommended
`/auth/error?error={error}&code={reason}`, where `code` is the reason, and with that template a
`sign_in_refused` redirect now reads `code=sign_in_refused&refusalCode=<your code>`. That template
carries no `reason` of its own: its `{reason}` sits inside `code=`, so it is filled there and
nothing is appended. A page built on the package's own readers (`createOAuthCallbackHandler`,
`OAuthCallback`) needs `reason` as its own parameter — with this template they find none, fall back
to `provider_error`, and drop the refusal code. Add `reason={reason}` to the template, or drop
`code={reason}` so `reason` is appended. Every caught error the redirect answers — and every
failure of a link callback, which answers only `oauthLink=failed` — is logged by
`@spfn/auth:service` as core's error handler would log it
(`errorLogLevel`): at error level for a fault (an untyped error, a typed 5xx), at warn for a refusal
(#382). A provider error read as `provider_error` leaves a warn line naming the provider's `error`
when it is a registered code, `unrecognised` otherwise, on a sign-in's callback and a link's alike. A
sign-in start for a provider that is not configured redirects with `failed` and leaves the warn line
`OAuth provider is not configured { provider }` (a `/_auth/oauth/:provider` segment that names no
registered provider is not logged). Put `{reason}` and `{refusalCode}` in the template
(`/auth/error?error={error}&why={reason}&key={refusalCode}`) to place them yourself; without them
they are appended as query parameters. A template with its own `refusalCode=` and no `{refusalCode}`
placeholder gets it twice, as `reason` always has — use the placeholder.
`createOAuthCallbackHandler` forwards `refusalCode`, and
`OAuthCallback`'s `onError(message, reason, refusalCode?)` and
`errorComponent(message, reason, refusalCode?)` receive the reason's sentence, the reason and the
refusal code; the handler and the component ignore the `error` text on their own URL.

### Callback Page

Create a callback page using the `OAuthCallback` component. It reads `userId`, `keyId` and
`returnUrl` from the query string the server redirected with — there is no `provider` or
`redirectTo` prop:

```typescript
// app/auth/callback/page.tsx
'use client';

import { OAuthCallback } from '@spfn/auth/nextjs/client';

export default function OAuthCallbackPage()
{
    return <OAuthCallback />;
}
```

`OAuthCallback` accepts `apiBasePath` (default `/api/rpc`), `loadingComponent`,
`errorComponent`, `onSuccess` and `onError`.

### Available Endpoints

| Route | Method | Purpose |
|-------|--------|---------|
| `/_auth/oauth/google` | GET | Start Google OAuth flow |
| `/_auth/oauth/google/callback` | GET | Google OAuth callback |
| `/_auth/oauth/google/url` | POST | Get the Google authorization URL (interceptor path) |
| `/_auth/oauth/:provider` | GET | Start the flow for any registered provider |
| `/_auth/oauth/:provider/callback` | GET | Callback for any registered provider |
| `/_auth/oauth/:provider/callback` | POST | `form_post` callback (Apple): 303 to the GET callback with the form fields in the query |
| `/_auth/oauth/:provider/url` | POST | Get the authorization URL for any registered provider |
| `/_auth/oauth/:provider/native` | POST | Native sign-in — verify a provider `id_token` from a mobile/web SDK |
| `/_auth/oauth/start` | POST | Get OAuth URL (API mode) |
| `/_auth/oauth/providers` | GET | List enabled providers: `providers` to sign in with, `linkOnly` for the link-only ones |
| `/_auth/oauth/finalize` | POST | Finalize OAuth session, or answer 202 with a second-factor challenge |
| `/_auth/oauth/:provider/unlink-notify` | GET/POST | Receives a provider-initiated unlink webhook — register it as Kakao's unlink webhook or Naver's disconnect callback URL. Once the signature verifies (for Naver, with a signed timestamp within five minutes of now), the social link and its stored tokens are deleted |
| `/_auth/oauth/:provider/link` | POST | Signed in: start attaching a provider identity to this account. The provider returns to the usual callback, which sends the browser back to `returnUrl?oauthLink=<outcome>` |
| `/_auth/oauth/:provider/unlink` | POST | Signed in: detach this account's identity of a provider, refused when it is the last way in |

Hono matches literal segments before `:provider`, so `/google` and `/providers` are taken by
their own routes and every other provider id falls through to the generic handlers.

> These are the routes that sign somebody **in** with a social account. `/_auth/oauth2/*` is a
> different feature — the OAuth 2.1 authorization server that lets an MCP client act as the
> signed-in user — and it is off until you configure it. It has its own guide:
> [MCP Clients](./mcp-clients.md).

### Custom Providers (Pluggable)

Provider dispatch runs off a registry, so a provider outside the built-in set can be plugged in at
runtime. The built-in `google`, `kakao`, `naver`, `github`, `apple` and `battlenet` register themselves; an
external package registers with `registerOAuthProvider()`. Apple's web flow (the browser, and
Android through a Custom Tab) needs `SPFN_AUTH_APPLE_SERVICES_ID`, `SPFN_AUTH_APPLE_TEAM_ID`,
`SPFN_AUTH_APPLE_KEY_ID` and one of `SPFN_AUTH_APPLE_PRIVATE_KEY` /
`SPFN_AUTH_APPLE_PRIVATE_KEY_FILE` — see
[Sign in with Apple in the `@spfn/auth` README](../../packages/auth/README.md#sign-in-with-apple-web-and-android).

```typescript
import { registerOAuthProvider, type OAuthProvider } from '@spfn/auth/server';

const myProvider: OAuthProvider = {
    id: 'superself',
    isEnabled: () => Boolean(process.env.MY_CLIENT_ID),
    getAuthUrl: (state) => `https://issuer.example.com/authorize?state=${state}`,
    // Required — registerOAuthProvider throws without it. 'S256': the package adds code_challenge
    // to the URL above, and the exchange must send options.codeVerifier as code_verifier. A
    // provider that cannot do PKCE declares pkce: { unsupported: true, reason: '…' } instead.
    pkce: 'S256',
    exchangeCodeForTokens: async (code, options) => ({ accessToken, refreshToken, expiresIn }),
    getUserInfo: async (accessToken) => ({ providerUserId, email, emailVerified }),
};

registerOAuthProvider(myProvider);
```

Once it is registered, `POST /_auth/oauth/start`, `GET /_auth/oauth/:provider` and
`GET /_auth/oauth/:provider/callback` handle that provider automatically — you do not write a
callback route of your own. The callback asks the provider first and then writes in one transaction
of its own, so a refusal part-way through leaves no orphan user behind — do not wrap a custom
callback that calls `oauthCallbackService()` in `Transactional()`. The provider id has to be a member of the
`SOCIAL_PROVIDERS` enum (`google`, `apple`, `github`, `kakao`, `naver`, `superself`, `battlenet`).

Battle.net never releases an email, so a Battle.net identity reaches an existing account only
through a link made from that account's session — see
[Battle.net](../../packages/auth/README.md#battlenet) and
[Linking a provider to a signed-in account](../../packages/auth/README.md#linking-a-provider-to-a-signed-in-account).

An app that wants a provider only as a linked identity makes it link-only with
`configureAuth({ oauthProviders: { battlenet: { signIn: false } } })`: every sign-in with it is
refused (`OAuthProviderLinkOnlyError`, `reason=link_only`) while linking and unlinking work as
before. The recent-authentication rule on link and unlink can be turned off per provider in the
same object (`recentAuth: { link: false }`) — only safe for a link-only provider. See
[Link-only providers and recent authentication](../../packages/auth/README.md#link-only-providers-and-recent-authentication).

The first sign-in with a provider identity may report an email an existing account already has.
`configureAuth({ oauthEmailMatch })` decides what happens, for every provider, web and native:
`'attach'` (the default, as in 0.3.0-beta.50) links a verified email to that account and refuses an
unverified one with `UnverifiedEmailLinkError`; `'reject'` refuses either way
(`OAuthEmailInUseError`, `reason=email_in_use`, native 409) and changes neither account;
`'separate'` makes a new account without the email, running `beforeRegister` as any sign-up does.
Any other value makes `configureAuth` throw, naming the allowed values — as does every other
policy value outside its set (`oauthProviders` names and flags, `oauthLink.recentAuth`, `csrf.mode`).
An identity already linked signs in to its account in every mode. An account holds one identity per
provider (a database constraint): an email match onto an account that already holds another identity
of the provider is refused with `OAuthProviderAlreadyLinkedError` (`reason=provider_already_linked`,
native 409). So someone who signed up with
Google and later signs in with Kakao on the same email lands in the Google account (`'attach'`),
sees the error page where the app can tell them to sign in with Google and connect Kakao
(`'reject'`), or gets a Kakao-only account (`'separate'`).

The match ignores case: an account stored as `Owner@Example.com` matches a provider that reports
`owner@example.com`, and a stored lower-case address wins over its case variants. When only
variants exist and there are several of them (`Owner@Example.com` and `OWNER@Example.com`, left
over from before email normalization), `'attach'` cannot tell which account is meant and refuses
with the same 409 `OAuthEmailInUseError` (`reason=email_in_use`) as `'reject'`. See
[When a first sign-in's email matches an existing account](../../packages/auth/README.md#when-a-first-sign-ins-email-matches-an-existing-account).

> The full interface specification (`OAuthProvider` / `NormalizedIdentity` / `OAuthTokens`) is under
> [Custom providers in the `@spfn/auth` README](../../packages/auth/README.md#custom-providers).

---

## Second factor (MFA)

Optional by default, and optional in the strong sense: an account that never enrols behaves
exactly as it did before, on every route. Each account turns it on for itself — unless the app
requires one with `createAuthLifecycle({ secondFactor: { required: true } })`, in which case an
account without one may only enrol (see above).

Two forms — a TOTP authenticator app, or a passkey the person already enrolled and has marked
as their second factor — and ten single-use recovery codes come with either. Enrolment is
`POST /_auth/mfa/totp/enroll` then `/_auth/mfa/totp/confirm`, both from the same signed-in
session — another session's `confirm` is told there is nothing to confirm, and an account that
enrolled a factor in between is asked for a step-up at `confirm` — and `GET /_auth/mfa/status` is
what an account screen renders from.

You need `SPFN_AUTH_TOKEN_ENCRYPTION_KEYS` set, even with no social login: it is the keyring
the TOTP secret is encrypted with at rest.

### Step-up on a new device

This is the part that changes how your sign-in screen works.

When somebody with a second factor signs in from a device their account has never seen,
`POST /_auth/login` answers **202** instead of 200. There is no session: the device key was
registered inactive, and the body carries a challenge that activates it.

```typescript
const result = await authApi.login.call({ body: { email, password } });

if (result.mfaRequired)
{
    // No session yet. Keep result.challenge.secret and ask for a code.
    setChallenge(result.challenge.secret);

    return;
}

router.push('/dashboard');
```

Then finish it. The client helpers do the whole second half:

```typescript
import {
    completeMfaWithCode,
    completeMfaWithRecoveryCode,
    completeMfaWithPasskey,
} from '@spfn/auth/client';

await completeMfaWithCode(authApi, challenge, code);
// Session cookie sealed. Navigate.
```

Offer the recovery-code field beside the code field. Somebody whose authenticator was on the
phone they just lost is precisely the person meeting this screen.

The same 202 comes back from `POST /_auth/oauth/:provider/native` and from
`POST /_auth/password/reset/complete`, and the same helpers finish all three. A password reset
that stops here has still reset the password and still signed every device out — that happens
before the step-up is asked for — so tell the person they are signed out everywhere and need
to finish.

### What you do not have to write

The Next.js proxy handles the cookie half by itself. On a 202 it seals a short-lived pending
cookie holding this browser's private key; on a successful verify it turns that into the
session and clears it. You never touch either.

Two refusals can come back from the proxy rather than the backend, and both mean the same
thing to a person: sign in again.

| code | when |
|------|------|
| `SESSION_PENDING_MISMATCH` | the verification succeeded, but this browser is not the one that started that sign-in |
| `SESSION_PENDING_EXPIRED` | more than ten minutes passed, so there is no pending cookie left |

### The web OAuth path

If you mount `createOAuthCallbackHandler()`, a social sign-in that needs a second factor
redirects to `SPFN_AUTH_MFA_CONFIRM_PATH` (default `/auth/mfa`) with `?challenge=` and
`?returnUrl=`. Build that page; it is the same screen as the password one, and
`completeMfaWithCode` finishes it the same way. Pass `mfaPath` to the handler to put it
somewhere else.

If you use the `OAuthCallback` page component instead, it posts the challenge to
`/_auth/oauth/finalize`, gets a 202 back, and navigates to the confirm page itself. The proxy
puts `SPFN_AUTH_MFA_CONFIRM_PATH` on that 202, so the one variable moves both flows; the
component's `mfaPath` prop is only an override.

### What a 202 has not done

No login event, no new-device event, no `lastLoginAt`. All three wait for the verify and then
fire together. This matters if you send "new device signed in" mail: an attacker who has only
the password produces no mail, because they have not signed in.

The pending key is invisible everywhere too — `listKeys` omits it, it cannot authenticate, and
anything that signs the account out deletes it. So "sign out everywhere" really does end an
attempt that is mid-step-up.

### Sensitive actions

Separately from sign-in, an enrolled account has to have proved its second factor on the
calling device within `SPFN_AUTH_MFA_STEP_UP_MINUTES` (default 10) before changing its
password, signing every device out, or changing the second factor itself. Otherwise the answer
is **403 `STEP_UP_REQUIRED`** and the remedy is `POST /_auth/mfa/step-up` followed by a retry —
from a browser with a passkey, `stepUpWithPasskey(api)` from `@spfn/auth/client`, which answers a
`PasskeyResult` (`busy` on a 503) and rejects on a server refusal as `completeMfaWithPasskey` does.
An app route that checks the proof itself (`checkSecondFactorProof`) takes the assertion from
`stepUpAssertion(api)`, which runs the ceremony and posts nothing; it is spent once, by whichever
consumer runs first. An account with
nothing enrolled never sees it. Registering the first passkey factor under a required policy opens
the window as well; no other registration does.

### Wrong codes

Every wrong second-factor proof counts against one budget per account, whichever route it came
through — the new-device `mfa/verify`, `mfa/step-up`, the TOTP `confirm` — so signing in again buys
no new tries. Five in fifteen minutes, and the account accepts no second-factor proof, right or
wrong, for fifteen minutes: **429 `SECOND_FACTOR_LOCKED`** with a `Retry-After` header. Show the
person when to try again rather than "wrong code". The lock ends by itself, the password sign-in
itself is not blocked, and `auth.mfa.locked` fires once when it begins — subscribe to it and mail
the owner. A code that is not six ASCII digits is simply a wrong code.

A passkey counts as a second factor only when its authenticator verified the person (a PIN or a
biometric). A security key with no PIN still signs its owner in, but a new device signed in with it
is asked for the second factor, and it cannot be marked as one.

---

## Registered devices

Auth keys are per-device, so a login never revokes the previous one and they accumulate on
purpose. `POST /_auth/keys/list` is what an account screen renders: each row carries
`deviceName`, `platform`, a truncated `fingerprintPrefix`, every moment as epoch
milliseconds, and the `registeredIp` / `registeredUserAgent` the key was first seen from —
display material, spoofable on any request that does not come through a verified proxy, so
render them and decide nothing by them. `revokeKey` signs one device out; `revokeAllKeys`
signs the others out, or everything with `includeCurrent: true`. A password change
(`PUT /_auth/password`) follows the same rule: every other device is signed out, and the one
that made the change stays signed in unless its body says `includeCurrent: true` — the
"this device is compromised" choice.

### Telling the owner a device appeared

A login event says a session began, not what it began on. `authDeviceRegisteredEvent` says
what it began on, and fires after commit on every channel that registers a key:

```typescript
import { authDeviceRegisteredEvent } from '@spfn/auth/server';

authDeviceRegisteredEvent.subscribe(async (payload) =>
{
    // { userId, keyId, algorithm, fingerprintPrefix, createdAtMillis, channel, mfaEnrolled,
    //   deviceName?, platform?, ip?, userAgent? }
    // channel: 'register' | 'signup-link' | 'invitation' | 'password' | 'oauth'
    //        | 'oauth-native' | 'device-code' | 'device-link' | 'password-reset' | 'passkey'
    //        | 'renewal'
    await sendNewDeviceMail(payload);
});
```

Key rotation is deliberately not announced — replacing the key of a device that is already
signed in is not a new device, and mail about it teaches people to ignore the mail that
matters. A sign-in counts as a replacement only when the old private key signs its
`replacementProof` (the Next.js proxy does this from the sealed session cookie); a sign-in
that merely names an `oldKeyId` is a new device, is announced, and is challenged on an
enrolled account — see [Replacing a device's key](../../packages/auth/README.md#replacing-a-devices-key). A sign-in that stopped at a second-factor challenge emits nothing until the
challenge is spent.

### The sign-out-everywhere link

Send that mail with the action it should offer. `createRevokeAllLink(userId)` mints a
one-time link that signs every device out **with no session at all** — which is the position
somebody who no longer trusts the device in front of them is in.

```typescript
import { createRevokeAllLink } from '@spfn/auth/server';

const { url, expiresAt } = await createRevokeAllLink(userId);   // default TTL 30 minutes
```

The `url` carries the plaintext token, because this flow sends no mail of its own: hand it to
the mail template and let it go — never a log line, a row or a job payload.

The link opens a page in your app (`SPFN_AUTH_REVOKE_ALL_CONFIRM_PATH`, default
`/account/revoke-all`), not an API route. The package ships no HTML, so you build that page
the way you build the login screen: a server component describes the link with
`confirmRevokeAllLink`, and a client component presses the button with `consumeRevokeAllLink`.

```tsx
// app/account/revoke-all/page.tsx — a server component
import { authApi } from '@spfn/auth';
import { RevokeAllButton } from './revoke-all-button';

export default async function RevokeAllLinkPage({ searchParams }: { searchParams: Promise<{ token?: string }> })
{
    const { token } = await searchParams;

    // Describing the link changes nothing, so a mail scanner that prefetches the
    // page has signed nobody out.
    const described = token
        ? await authApi.confirmRevokeAllLink.call({ body: { token } }).catch(() => null)
        : null;

    if (!token || !described)
    {
        return <p>This link cannot be used. Request a new one from the mail you received.</p>;
    }

    return <RevokeAllButton token={token} {...described} />;
}
```

```tsx
// app/account/revoke-all/revoke-all-button.tsx
'use client';
import { useState } from 'react';
import { authApi } from '@spfn/auth';

interface RevokeAllButtonProps
{
    token: string;
    expiresAt: string;
    activeKeyCount: number;
}

export function RevokeAllButton({ token, expiresAt, activeKeyCount }: RevokeAllButtonProps)
{
    const [revokedCount, setRevokedCount] = useState<number | null>(null);
    const [failed, setFailed] = useState(false);

    async function signOutEverywhere()
    {
        await authApi.consumeRevokeAllLink.call({ body: { token } })
            .then(answer => setRevokedCount(answer.revokedCount), () => setFailed(true));
    }

    if (revokedCount !== null)
    {
        return <p>Signed out of {revokedCount} device(s).</p>;
    }

    return (
        <main>
            <p>
                {activeKeyCount} device(s) are signed in to your account. This link stops working at{' '}
                <time dateTime={expiresAt}>{expiresAt}</time>.
            </p>
            {failed && <p>This link cannot be used any more. Nothing was changed.</p>}
            <button onClick={signOutEverywhere}>Sign out everywhere</button>
        </main>
    );
}
```

Describing changes nothing, so a mail scanner that prefetches the page has signed nobody
out; only the button consumes the link. The page needs no CSRF token and no frame guard:
there is no session on it, and the token in the link is the whole credential. Show every
refusal the same way, and keep the token — it is in the page URL — out of your logs and
analytics.

The token rules, every refusal, the rate limit and the two settings are in
[Registered devices](../../packages/auth/README.md#registered-devices-key-management) and
[The sign-out-everywhere link](../../packages/auth/README.md#the-sign-out-everywhere-link)
in the `@spfn/auth` README.

---

## Session Management

### How Sessions Work

1. **Login/Register**: Client generates a key pair → sends public key to server → server stores it
2. **Request**: Client signs a JWT with private key → sends in `Authorization` header
3. **Verification**: Server verifies JWT signature with stored public key
4. **Next.js**: Sessions are also stored in encrypted HttpOnly cookies for Server Components

### Session in Server Components

```typescript
// app/page.tsx
import { getSession } from '@spfn/auth/nextjs/server';
import { redirect } from 'next/navigation';

export default async function HomePage()
{
    const session = await getSession();

    if (!session)
    {
        redirect('/auth/login');
    }

    redirect('/dashboard');
}
```

`getSession()` proves that this server sealed the cookie for that user id — the account the
backend authenticated at sign-in, never a value a page posted — and that it has not expired. It
is not a live check: a key revoked or an account suspended since then still reads as signed in.
Render with it; for authorization or the user's data, call the backend (a guard,
`authApi.getAuthSession`, or your own authenticated route).

### Server Component Guards

```typescript
// app/admin/layout.tsx
import { RequireAuth, RequireRole } from '@spfn/auth/nextjs/server';

export default function AdminLayout({ children }: { children: React.ReactNode })
{
    return (
        <RequireAuth>
            <RequireRole roles={['superadmin', 'admin']}>
                {children}
            </RequireRole>
        </RequireAuth>
    );
}
```

Available guard components. All three are async Server Components, and all three take an
optional `fallback` — render that instead of redirecting when the check fails.

| Component | Props | Purpose |
|-----------|-------|---------|
| `RequireAuth` | `redirectTo?` (default `/auth/login`), `fallback?` | Redirects to login if not authenticated |
| `RequireRole` | `roles: string \| string[]`, `redirectTo?` (default `/unauthorized`), `fallback?` | Requires **at least one** of the roles |
| `RequirePermission` | `permissions: string \| string[]`, `redirectTo?` (default `/unauthorized`), `fallback?` | Requires **at least one** of the permissions |

> Note the difference from the route middleware: `requirePermissions` on a route is an AND
> check, while the `RequirePermission` component is an OR check.

#### Guard timeout

The guards — and `getUserRole`, `getUserPermissions`, `hasAnyRole`, `hasAnyPermission` — reach
the backend through one call, `getAuthSessionData()`. Unset, it waits as long as the API client
does: `SERVER_TIMEOUT`, 120 s by default, the same variable the backend uses for its own
requests, so it cannot be lowered for the guards alone. `SPFN_AUTH_GUARD_TIMEOUT` (milliseconds,
`.env.local`, no default) bounds that one lookup:

```bash
SPFN_AUTH_GUARD_TIMEOUT=3000   # a few seconds; > 0 and <= 2147483647
```

**A lookup that times out is an error, not a sign-out**: the guard throws it, so your error
boundary renders, the cookies stay and nobody is redirected to sign in — the same as a backend
that answers 5xx or cannot be reached. Only a refusal of the key or the account (the codes on
which the proxy clears the cookies) reads as signed out — and a visitor with no readable session
cookie, for whom no lookup is made. A malformed value is refused by env
validation; at runtime it throws an error naming the variable.

The variable bounds only this lookup. The passkey and MFA client helpers (`enrollPasskey`,
`signInWithPasskey`, `completeMfaWithPasskey`, …) take a client and wait as long as it does; to
bound them, pass `createApi<AuthRouter>({ timeout: 5000 })`, or use `.timeout()` on your own
calls — `authApi.login.timeout(5000).call(...)`.

### Logout

```typescript
import { authApi } from '@spfn/auth';

// Revokes the current key and expires every cookie of the package —
// the session and the pending cookies a flow left behind
await authApi.logout.call({});
```

A bound session (below) whose key has expired but is still inside its renewal grace can sign out
too: the key is revoked rather than left renewable. Past the grace the key is already dead, and the
proxy clears the cookies either way.

### Session TTL

Configure via environment variable:

```bash
SPFN_AUTH_SESSION_TTL=7d    # 7 days (default)
SPFN_AUTH_SESSION_TTL=30d   # 30 days
SPFN_AUTH_SESSION_TTL=12h   # 12 hours
SPFN_AUTH_SESSION_TTL_REMEMBER=30d   # a kept session: the sign-in posted remember: true (default 30d)
```

A sign-in that posts `remember: true` ("keep me signed in") gets
`SPFN_AUTH_SESSION_TTL_REMEMBER`. Any other session lives the first of these that is set:
`configureAuth({ sessionTtl })`, `SPFN_AUTH_SESSION_TTL`, and otherwise seven days. `remember`
is a boolean — the client chooses whether a session is kept, never how long; any other value is
refused with 400 (a string such as `'30d'` used to set the lifetime itself). A malformed value at the level that answers throws rather than falling through, and a
malformed `SPFN_AUTH_SESSION_TTL` is refused when the environment is validated (`spfn env
validate`, or the server's boot check for a registry the app lists in
`defineServerConfig().env({ registries })`), with a message naming the variable and the
accepted forms.

Before `@spfn/auth` 0.3.0-beta.33 the variable was ignored and every session lasted seven days.
It now takes effect: an app that had it set gets that lifetime after upgrading.

### Session binding

A web session's signing key is sealed **inside** the session cookie, which is what makes the
cookie a credential rather than a pointer to one — and it means a copy of the cookie *is*
that device. It signs exactly as the original does, registers no key and raises no new-device
notice. Session binding is the opt-in that closes that window, for an account that has a
platform passkey.

```typescript
await authApi.setSessionBinding.call({ body: { mode: 'passkey' } });
// → { mode: 'passkey', keyExpiresAtMillis }
```

What turning it on changes:

- The session runs on a key that lives **24 hours** (`SPFN_AUTH_BOUND_KEY_TTL_HOURS`) instead
  of ninety days, and only a fresh WebAuthn assertion can put a new one in the cookie. The
  copy cannot produce one, so it stops working at the first renewal.
- When the key runs out the proxy answers 401 `SessionRenewalRequiredError` and **keeps the
  cookies**: the session is waiting on one prompt, not finished. A client component calls
  `renewSession(api)`, and `RequireAuth` takes `renewalPath` (default
  `SPFN_AUTH_SESSION_RENEW_PATH`, `/auth/renew`) to send a server-rendered page there, since
  a server component cannot run a ceremony. Renewal stays possible for **seven days** past
  expiry (`SPFN_AUTH_BOUND_KEY_RENEW_GRACE_HOURS`, default `168`); past that, sign in again.
- A bound session presented from a different **browser family** than its key row recorded is
  refused 401 `SessionContextChangedError` by the backend, and the proxy clears its cookies.
  The comparison is coarse on purpose — five families, no desktop/mobile axis — so a version
  bump or "Request desktop site" is the same browser. A request with no `user-agent` is the
  family `other`, like any other value: the SPFN client forwards the browser's `User-Agent`
  from a server component, and a custom server-side caller must do the same. Sign-out is not
  checked.
- `listKeys` rows gain `concurrentUseAtMillis`: the last time one key was seen from two
  attested addresses at once. Show it and notify on it — it is never a refusal, because
  addresses change legitimately several times an hour.

Turning it on binds **every** web session of the account — the copy the owner may be reacting
to included — not only the one that asked; native and device-code keys are untouched. Turning
it **off** asks for a fresh passkey assertion or the account password —
`disableSessionBinding(api)` from `@spfn/auth/client` — and never for key age alone, since a
cookie copied minutes after a sign-in carries exactly that. It returns the bound keys not yet
expired to ordinary ones and revokes those already expired, inside their grace or past it — only a
passkey could have renewed them — and the daily `auth.mfa.sweep` revokes those past their grace:
a bound key past its grace is a dead key. The owner's other browsers whose bound session had
already expired sign in again.

While binding is on, a session lets no other credential in without the passkey: approving a
device-code sign-in, issuing a device link, adding a passkey, setting a first password, linking a
social identity and consenting to an OAuth2 client each answer 403 `PASSKEY_PROOF_REQUIRED` until
the request carries an assertion made for it — `provePasskey(api, procedure)` from
`@spfn/auth/client` runs the ceremony.

> It needs a deployment where `proxy-guard` is configured: a key is bound only on a request
> tagged `clientType: 'web'`, the one signal the backend has that a request came through the
> proxy holding the cookie. Without it, `setSessionBinding` answers 400
> `SessionBindingUnavailableError` rather than turning on a switch that would protect
> nothing. An account that did not opt in is unchanged in every response, cookie and query.

The full model — what a copy can still do before the key expires, how the renewal routes are
bound to the expiring key, and the fail-closed re-seal — is in
[Session binding](../../packages/auth/README.md#session-binding) in the `@spfn/auth` README.

### Cookie Secure Flag

Session cookies have the `Secure` flag enabled by default in production (`NODE_ENV=production`). This means cookies are only sent over HTTPS. Every cookie the package writes — the proxy's, `saveSession`'s, `clearSessionCookies`' and the OAuth callback handler's — takes the flag from the setting below.

For HTTP-only environments (e.g. bastion server accessed via plain HTTP), override with:

```bash
# .env.local
SPFN_AUTH_COOKIE_SECURE=false
```

| Value | Behavior |
|-------|----------|
| unset | `Secure` follows `NODE_ENV === 'production'` |
| `true` | Always set `Secure` flag |
| `false` | Never set `Secure` flag |

> **Warning:** Only set `SPFN_AUTH_COOKIE_SECURE=false` in non-public staging environments. Disabling `Secure` on a public-facing server exposes session cookies to network interception.

### CSRF Protection

Mutations authenticated by the session cookie are CSRF-checked by default, in the
Next.js proxy. There is nothing to write in an app: the proxy issues the token
alongside the session and the api client sends it back.

**Threat model.** The session cookie is `SameSite=Lax`, which already blocks the
classic cross-site form POST. This covers the rest: a sibling subdomain that can write
cookies on the parent domain (an XSS on `blog.example.com` aimed at
`app.example.com`), browsers that predate or mis-implement Lax, and a domain layout
that later drifts to `SameSite=None`.

**Out of scope: same-origin XSS.** Script running on your own origin can read the
token cookie and call the API as the user. That is true of every CSRF token scheme —
CSP and output escaping are the defence, not this.

**How it works.** On login, OAuth finalize, key rotation and every session renewal the
proxy sets `spfn_csrf`, a readable (non-HttpOnly) cookie carrying only an HMAC of the
session's key id under a subkey derived from `SPFN_AUTH_SESSION_SECRET` — no new
variable. The client mirrors it into the `x-spfn-csrf` header. The proxy **recomputes**
the expected value from the session it just unsealed and compares in constant time; it
never compares the cookie against the header, so a cookie a sibling subdomain tossed
in never verifies. The token is bound to the key id, so key rotation invalidates it and
the same response that rotates or renews the session reissues the cookie. A session
that predates the feature gets one on its first authenticated response, so upgrading
never asks anyone to sign in again.

Requests the proxy does not authenticate from the session cookie are untouched: no
session, direct-to-backend bearer clients, `clientProofV1`, machine and ops tokens. A
request with no session is answered exactly as before (backend 401), so a refusal never
reveals whether anyone is signed in.

```bash
# .env.local — the proxy runs in the Next.js process
SPFN_AUTH_CSRF=enforce
```

| Value | Behavior |
|-------|----------|
| unset | `warn` — allow the request, log one line per request that would be refused |
| `warn` | Same as unset |
| `enforce` | Refuse with `403 {"error":"Forbidden","message":"CSRF token missing or invalid"}` |
| `off` | No check |

Existing apps get signal before breakage. Watch the `@spfn/auth:interceptor:csrf` logs
in `warn`, then switch to `enforce`. `spfn init` scaffolds new apps at `enforce`.

Endpoints a browser session never calls — webhook receivers that authenticate
themselves by signature — can be exempted by exact backend route path:

```typescript
import { configureAuth } from '@spfn/auth/server';

configureAuth({
    csrf: { mode: 'enforce', exemptPaths: ['/webhooks/stripe'] },
});
```

The client mirrors the cookie into the header on **every** RPC call, GET-shaped ones
included. It has no route map — the proxy resolves `routeName` to a method — so it
cannot tell a read from a bodyless mutation like `logout` (`POST /_auth/logout`) or
`revokeOpsToken` (`DELETE /_auth/ops-tokens/:id`), both of which travel as GET. The
proxy checks against the resolved **route** method, so reads are never checked wherever
the header turns up.

Server Components and Server Actions are unaffected: reads resolve to GET routes, and a
server-side mutation carries the header on its own — the api client reads the whole
cookie jar through `next/headers`.

A refused call in a live app usually means the token cookie went missing or went stale.
Two mechanisms repair it: the 403 itself carries a fresh `spfn_csrf`, so a browser that
repeats the mutation succeeds; and any authenticated response whose request had a
missing or mismatched cookie reissues the right one. The client does not retry, so the
user sees one failure first. Neither repair reaches the browser when the refused call
was made *from* the server — a Server Component cannot set cookies and Next.js discards
`Set-Cookie` from the api client's own fetch — so there the next browser-originated
request is what heals it.

See the [@spfn/auth README](../../packages/auth/README.md#csrf-protection) for the
full design.

---

## API Endpoints Reference

### Auth

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/_auth/codes` | POST | — | Send verification code |
| `/_auth/codes/verify` | POST | — | Verify code, get temp token |
| `/_auth/register` | POST | — | Register new account |
| `/_auth/login` | POST | — | Login with email/phone |
| `/_auth/logout` | POST | Required | Revoke current key |
| `/_auth/keys/rotate` | POST | Required | Rotate public key |
| `/_auth/keys/list` | POST | Required | List the caller's registered devices |
| `/_auth/keys/revoke` | POST | Required | Sign one device out |
| `/_auth/keys/revoke-all` | POST | Required | Sign every device out |
| `/_auth/keys/revoke-all/confirm` | POST | — | Describe a mailed sign-out-everywhere link; there is no session here |
| `/_auth/keys/revoke-all/consume` | POST | — | Spend that link: sign every device out |
| `/_auth/mfa/totp/enroll` | POST | Required | Mint a TOTP secret and its `otpauth://` URI |
| `/_auth/mfa/totp/confirm` | POST | Required | Spend the first code; answers the ten recovery codes |
| `/_auth/mfa/status` | GET | Required | `{ enrolled, methods, recoveryCodesRemaining }` |
| `/_auth/mfa/step-up` | POST | Required | Re-prove the second factor on this device |
| `/_auth/mfa/step-up/options` | POST | Required | Options for a step-up by passkey |
| `/_auth/mfa/disable` | POST | Required + step-up | Remove the second factor |
| `/_auth/mfa/passkey/mark` | POST | Required + step-up | Mark or unmark a passkey as the second factor |
| `/_auth/mfa/recovery/regenerate` | POST | Required + step-up | Ten fresh codes; every earlier one stops verifying |
| `/_auth/mfa/verify` | POST | — | Finish a sign-in that answered 202 — it runs before a session exists |
| `/_auth/mfa/verify/options` | POST | — | Options for finishing that sign-in with a passkey |
| `/_auth/session/binding` | POST | Required | Turn session binding on or off |
| `/_auth/session/binding` | GET | Required | Whether it is on, and when this session's key expires |
| `/_auth/session/binding/disable/options` | POST | Required | The challenge that proves it is you before turning it off |
| `/_auth/session/renew/options` | POST | Renewing key | Begin renewing a bound key — signed by the key being renewed, which may be past expiry |
| `/_auth/session/renew/verify` | POST | Renewing key | Verify the assertion; answers exactly as `/_auth/login` |
| `/_auth/password` | PUT | Required | Change password; signs every other device out (`includeCurrent: true`: this one too) |
| `/_auth/session` | GET | Required | Get session info |
| `/_auth/channels` | GET | — | Which channels the app offers: `{ signup, passwordReset, deviceCode, deviceLink, passkeyLogin, invitations, selfDeletion }` |
| `/_auth/tokens` | POST | Required | Issue one-time token |
| `/_auth/device/start` | POST | — | Begin device-code login: park a key, get the codes |
| `/_auth/device/start/web` | POST | — | `device/start` for a browser behind the Next.js proxy, which supplies the key; shares its rate limit |
| `/_auth/device/poll` | POST | — | Ask whether the request was answered; collects the login. `waitMillis` makes it a long poll |
| `/_auth/device/info` | POST | Required | Describe the device asking to be let in |
| `/_auth/device/approve` | POST | Required | Let the waiting device in |
| `/_auth/device/deny` | POST | Required | Refuse the waiting device |
| `/_auth/device/link/issue` | POST | Required | Device link: show a code a new device can come in by |
| `/_auth/device/link/redeem` | POST | — | Park the new device's key on that code; get the match number to show |
| `/_auth/device/link/redeem/web` | POST | — | `device/link/redeem` for a browser behind the Next.js proxy, which supplies the key; shares its rate limit |
| `/_auth/device/link/status` | POST | Required (issuing key) | Where the link stands; the device and three numbers once redeemed. `waitMillis` long-polls |
| `/_auth/device/link/confirm` | POST | Required (issuing key) | Pick the number the new device shows; a wrong pick denies the link |
| `/_auth/device/link/deny` | POST | Required (issuing key) | Refuse the new device |
| `/_auth/device/link/cancel` | POST | Required (issuing key) | Close the link before its key is collected |
| `/_auth/device/link/poll` | POST | — | Ask whether the issuer picked; collects the login. A wrong pick answers `DeviceLinkWrongMatchError`, a refusal `DeviceLinkDeniedError`. `waitMillis` long-polls |

> **Device-code login** signs in a device that has no key on file yet — a TV, a console, a
> headless CLI. It shows a short `XXXX-XXXX` code from `start`; the account owner enters that
> code on a device that is already signed in (`info` shows which device is asking, then
> `approve`); the waiting device's next `poll` registers its key and answers exactly as
> `/_auth/login` does. A global sign-out (`keys/revoke-all`, a password change, a deletion
> request) also cancels approvals not yet collected. A `poll` that sends `waitMillis` is held
> until the owner answers or the wait runs out (capped at `maxWaitMs`, default 20s), so the
> device does not have to tick every few seconds. TTL, poll interval and the long-poll cap are
> configured via `createAuthLifecycle({ deviceAuth })`; the full flow and its security model are documented in
> `packages/auth/README.md`.

> **Device link** is the same thing the other way round. A device that is already signed in
> calls `link/issue` and shows the code (as text, and as a QR its client draws); the new device
> sends it to `link/redeem` with its public key and shows the two-digit match number it gets
> back; the signed-in device is shown the new device and three numbers and picks that one with
> `link/confirm`. The new device's next `link/poll` registers its key and answers exactly as
> `/_auth/login` does. Only the key that signed `issue` can see or answer the link, and the link
> dies with that key. The code lives 5 minutes (`createAuthLifecycle({ deviceLink: { ttlMs } })`);
> see "Device link" in `packages/auth/README.md`.

> There is no account-existence endpoint. `POST /_auth/exists` was removed on purpose — it
> let anyone enumerate registered users — and the login path is timing-equalized so existence
> cannot be inferred from it either.

### User Profile

| Route | Method | Auth | Purpose |
|-------|--------|------|---------|
| `/_auth/users/profile` | GET | Required | Get user profile |
| `/_auth/users/profile` | PATCH | Required | Update user profile |
| `/_auth/users/username/check` | GET | Required | Check username availability |
| `/_auth/users/username` | PATCH | Required | Update username |
| `/_auth/users/locale` | PATCH | Required | Update locale (the built-in `locale` setting) |
| `/_auth/users/settings` | GET | Required | List the caller's settings |
| `/_auth/users/settings/:key` | GET | Required | Read one setting |
| `/_auth/users/settings/:key` | PUT | Required | Write one setting (`{ value }`) |
| `/_auth/users/settings/:key` | DELETE | Required | Reset one setting to its default |

### Invitations

| Route | Method | Auth | Permission | Purpose |
|-------|--------|------|-----------|---------|
| `/_auth/invitations/:token` | GET | — | — | Get invitation details |
| `/_auth/invitations/accept` | POST | — | — | Accept invitation |
| `/_auth/invitations` | POST | Required | `user:invite` | Create invitation |
| `/_auth/invitations` | GET | Required | `user:read` | List invitations |
| `/_auth/invitations/cancel` | POST | Required | `user:invite` | Cancel invitation |
| `/_auth/invitations/resend` | POST | Required | `user:invite` | Resend invitation (new link; the old one stops working) |
| `/_auth/invitations/delete` | POST | Required | `superadmin` | Delete invitation |

All seven answer 404 `CHANNEL_DISABLED` unless the app states `channels.invitations: true`; the
invitation services stay callable.

The invitation token is stored only as a hash. Create and resend answer it (with
`invitationUrl`) once, and `invitationCreatedEvent` carries it for your mailer; the list
answers no token. Resend and cancel also require the right to assign the invitation's role, as
create does. An unknown token answers 404, an accepted, cancelled or expired one 410 — also when
a resend or cancel committed while the acceptance ran. A resend or cancel that loses such a race
answers 409 `InvitationChangedError` and writes nothing.

**Breaking:** a screen that copied the link from the list must call resend, which issues a new
link and stops the old one. See the package README, "Migration — invitation links are hashed
and shown once".

---

## Error Handling

Auth provides specific error classes for each failure scenario:

```typescript
import { AuthError } from '@spfn/auth/errors';

try
{
    await authApi.login.call({ body: { email, password } });
}
catch (error)
{
    if (error instanceof AuthError.InvalidCredentialsError)
    {
        // Wrong email or password (401) — and also a disabled or pending-deletion
        // account, whatever the password: password login never tells them apart
    }
}
```

### Error Classes

| Error | Status | When |
|-------|--------|------|
| `InvalidCredentialsError` | 401 | Wrong email/password |
| `InvalidTokenError` | 401 | Malformed or invalid JWT |
| `TokenExpiredError` | 401 | JWT has expired |
| `KeyExpiredError` | 401 | Public key has expired |
| `AccountDisabledError` | 403 | Account is suspended/inactive — passkey, OAuth, device code and every authenticated route; password login answers `InvalidCredentialsError` |
| `AccountPendingDeletionError` | 403 | Account is within its deletion grace period (`details.purgeScheduledAt`) — the same doors; password login answers `InvalidCredentialsError` |
| `DeletionAlreadyRequestedError` | 409 | Deletion already requested (or account already purged) |
| `DeletionNotRequestedError` | 404 | No pending deletion request to cancel/purge |
| `ImmediateDeletionNotAllowedError` | 403 | Self-service `immediate: true` without `deletion.allowSelfImmediate` |
| `PurgeHookFailedError` | 500 | `deletion.onPurge` threw; the purge rolled back. It names the hook, `requestId`, and what the hook threw by class name and SQLSTATE only — no `cause` |
| `AccountAlreadyExistsError` | 409 | Email/phone already registered |
| `InsufficientRoleError` | 403 | Missing required role |
| `InsufficientPermissionsError` | 403 | Missing required permission |
| `InvalidVerificationCodeError` | 400 | Wrong verification code |
| `InvalidVerificationTokenError` | 400 | Invalid verification token |
| `RegistrationRejectedError` | 403 | A `beforeRegister` hook rejected the signup |
| `SignInRefusedError` | 403 | The app's `signIn.admit` refused the sign-in; `details.code` is the app's reason (mobile contract 0.14.7) |
| `PasswordChangeRefusedError` | 403 | The app's `passwordChange.admit` refused a password change or a reset's completion; nothing written; `details.code` is the app's reason |
| `PasswordChangeHookFailedError` | 500 | `passwordChange.admit` or `changed` threw; the change rolled back. It names the hook, `userId`, and what the hook threw by class name and SQLSTATE only |
| `OAuthProviderLinkOnlyError` | 403 | A sign-in used a provider the app made link-only |
| `OAuthEmailInUseError` | 409 | A first social sign-in's email belongs to an existing account and `oauthEmailMatch` is `'reject'` |
| `OAuthProviderAlreadyLinkedError` | 409 | `OAUTH_PROVIDER_ALREADY_LINKED`: the account already holds an identity of this provider — a link start, or a first social sign-in matching it by email |
| `OAuthSignInContendedError` | 409 | `OAUTH_SIGN_IN_CONTENDED`: a concurrent sign-in or sign-up committed the same identity or address first, and the sign-in run again could not settle it; a new sign-in does |
| `SignupDisabledError` | 403 | `SIGNUP_DISABLED`: a first social sign-in would have created an account and `channels.signup` is `false` |
| `ChannelDisabledError` | 404 | `CHANNEL_DISABLED`: a route of a channel the app turned off with `channels`; `details.channel` names it |
| `SecondFactorEnrolmentRequiredError` | 403 | `SECOND_FACTOR_ENROLMENT_REQUIRED`: the app requires a second factor and this account has no listed one; only the enrolment routes answer |
| `PasswordChangeRequiredError` | 403 | `PASSWORD_CHANGE_REQUIRED`: the account (a seeded admin, say) must change its password first; only the change and what leads to it answer; `details.requirements` (mobile contract 0.15.0) |
| `SecondFactorMethodDisabledError` | 404 | `SECOND_FACTOR_METHOD_DISABLED`: a route of a method `secondFactor.methods` does not list, or recovery codes turned off; `details.method` names it |
| `SecondFactorRequiredError` | 409 | `SECOND_FACTOR_REQUIRED`: removing the last listed second factor while one is required |
| `ReservedUsernameError` | 400 | Username is reserved |
| `UsernameAlreadyTakenError` | 409 | Username already in use |

---

## Events

Subscribe to auth events for side effects like analytics, notifications, or audit logging:

```typescript
import { authLoginEvent, authRegisterEvent } from '@spfn/auth/server';

authLoginEvent.subscribe((payload) =>
{
    // payload: { userId, provider: 'email'|'phone'|'google'|… , email?, phone? }
    console.log(`User ${payload.userId} logged in via ${payload.provider}`);
});

authRegisterEvent.subscribe(async (payload) =>
{
    // payload: { userId, provider, email?, phone?, metadata? }
    if (payload.email) await sendWelcomeEmail(payload.email);
});
```

`subscribe()` returns an unsubscribe function. To handle an event in a background job
instead, bind it with `.on(event)` from `@spfn/core/job`.

### Available Events

| Event | Payload |
|-------|---------|
| `authLoginEvent` | `{ userId, provider, email?, phone? }` |
| `authRegisterEvent` | `{ userId, provider, email?, phone?, metadata? }` |
| `authDeviceRegisteredEvent` | `{ userId, keyId, algorithm, fingerprintPrefix, createdAtMillis, channel, mfaEnrolled, deviceName?, platform?, ip?, userAgent? }` — fires whenever a device key is registered, on every channel that registers one. See [Registered devices](#registered-devices) |
| `invitationCreatedEvent` | `{ invitationId, email, token, roleId, invitedBy, expiresAt, isResend, metadata? }` |
| `invitationAcceptedEvent` | `{ invitationId, email, userId, roleId, invitedBy, metadata? }` |
| `authDeletionRequestedEvent` | `{ userId, userPublicId, purgeScheduledAt, requestedBy }` |
| `authDeletionCancelledEvent` | `{ userId, userPublicId }` |
| `authDeletionCompletedEvent` | `{ userPublicId, purgeStrategy }` — carries no PII, not even `userId` |
| `oauthUnlinkedEvent` | `{ userId, provider, providerUserId, reason? }` — fires just after a social link is deleted because the provider unlinked it. Subscribe to it for follow-up policy, such as cascading into account deletion |

### Rejecting a Registration (`beforeRegister`)

Events fire after the user already exists, so they cannot reject a signup. For
server-enforced signup policy (age gate, invite-only domains, block lists), inject a
validator with `configureAuth` — it runs before the user row is created on every
registration channel (`credentials`, `oauth`, `invitation`) and throwing rejects the
registration:

```typescript
import { configureAuth } from '@spfn/auth/server';
import { RegistrationRejectedError } from '@spfn/auth/errors';

configureAuth({
    beforeRegister: async ({ channel, provider, email, phone, metadata }) =>
    {
        if (!isOldEnough(metadata?.birthDate))
        {
            throw new RegistrationRejectedError({ message: 'Age requirement not met' });
        }
    },
});
```

On the `oauth` channel the hook can run twice for one sign-in: a sign-in that lost a race with a
concurrent sign-in or sign-up of the same identity or address is rolled back and run once more.
A rejection is not retried; events fire once, for the attempt that committed.

See the [`@spfn/auth` README](../../packages/auth/README.md#registration-gate-beforeregister)
for ordering guarantees and per-channel notes.

---

## Mobile clientProofV1 (`@spfn/auth/client-proof`)

Auth profile for native mobile SDKs (spfn-mobile Swift/Kotlin). Instead of cookies or JWT,
each request carries an ECDSA P-256 signature (SHA-256, raw `r‖s` 64 bytes as base16-lower —
DER is rejected) over `(profile, method, path, clientId, keyId, nonce, issuedAtMillis,
bodySha256)` in `x-spfn-*` headers; the server verifies against the public key registered
under `x-spfn-key-id`, in the fixed order revoked → session → expired → replayed → signature,
and answers with a 6-code contract error envelope. Request/response bodies must be
byte-canonical JSON (SPFN-CANON-JSON-1).

Two ways to serve it:

- **Dev surface** — `createClientProofDevHandler(...)` serves the three contract operations
  (`/v1/auth/client-proof/handshake`, `/v1/echo`, `/v1/items/list`) plus `/control` test
  hooks. `examples/04-mobile-contract-dev` is the runnable wiring; the spfn-mobile
  integration suites point at its base URL.
- **Your own server** — `createClientProofGuard(state)` protects session-required routes
  (tags `clientType: 'mobile'`), and the handshake route is assembled from
  `admitClientProofRequest` + `state.openSession`.

Usage snippets, the admission-order rationale, and the canonical-bytes rule live in the
[`@spfn/auth` README](../../packages/auth/README.md#mobile-clientproofv1-spfnauthclient-proof).
Public keys (SPKI DER base64) are registered at construction or via the dev
`/control/register-key` hook — the private half stays on the client (hardware-held on
mobile). A production enrollment/rotation flow is tracked separately (phase 2).

---

## Troubleshooting

### "relation \"spfn_auth.users\" does not exist" (missing auth tables)

Auth tables are **not** created by `spfn db push`'s schema diff — package schemas are excluded
from push on purpose. They are created by the migration files bundled inside `@spfn/auth`,
which `spfn db migrate` and `spfn db push` apply before anything of the project schema;
`spfn db push --dry-run` lists the pending ones by name and applies nothing:

```bash
pnpm spfn db status    # shows applied/pending migrations per package
pnpm spfn db migrate   # applies @spfn/auth migrations + project migrations
```

If you installed the package with plain `pnpm add @spfn/auth` (instead of `spfn add`), no
migration has run yet — `spfn db migrate` is required once before the auth routes work.

### "Refusing to start: N pending migration(s)"

The server checks migration state before it serves anything, and stops when the database
is behind the code. This is the same failure as above, moved to boot: without the check,
the server starts, passes its health check, and 500s on the first request touching a
column the migration would have added.

Read the list it prints, then run `pnpm spfn db migrate`. It happens most often right
after upgrading `@spfn/auth` — a new version can carry new columns.

To start anyway (a harness that migrates later, a rollout that must proceed), pass
`spfn dev --allow-pending-migrations`, or set `SPFN_ALLOW_PENDING_MIGRATIONS=true` where
no flag can be passed. Both log the pending list as a warning instead.

The same refusal names `bookkeeping does not match local migrations` when the project's
`drizzle.__drizzle_migrations`, written before drizzle-orm 1.0, has a row no folder in
`src/server/drizzle` matches. `spfn db migrate` refuses that database too, so the opt-outs above
do not start it; restore the folder or correct the row first.

### "SPFN_AUTH_SESSION_SECRET is required"

`SPFN_AUTH_SESSION_SECRET` must be set in `.env.local` (Next.js side). It must be at least 32 characters.

```bash
# .env.local
SPFN_AUTH_SESSION_SECRET="generate-a-cryptographically-secure-32-char-string"
```

### Login succeeds but session is empty

The auth interceptor is not registered. Make sure `import '@spfn/auth/nextjs/api'` is the **first import** in your RPC proxy route:

```typescript
// app/api/rpc/[routeName]/route.ts
import '@spfn/auth/nextjs/api';  // ← Must be first!
import { appRouter } from '@/server/router';
import { createRpcProxy } from '@spfn/core/nextjs/server';

export const { GET, POST } = createRpcProxy({ router: appRouter });
```

### All routes return 401

You applied `authenticate` globally but forgot to `.skip(['auth'])` on public routes. Add `.skip(['auth'])` to routes that don't require authentication:

```typescript
export const getStatus = route.get('/status')
    .skip(['auth'])
    .handler(async (c) => ({ status: 'ok' }));
```

### Auth routes not found (404 on `/_auth/*`)

`authRouter` is not registered. Mount it with `.packages()`:

```typescript
// ✅ Correct
export const appRouter = defineRouter({ ... })
    .packages([authRouter]);

// ❌ Not the supported mount — the routes are served, but typed and mapped as the app's own
export const appRouter = defineRouter({
    auth: authRouter,
});
```

### Admin account not created on startup

Check that `createAuthLifecycle()` is registered in `server.config.ts` and at least one admin env var format is set:

```bash
# .env.server — pick one format
SPFN_AUTH_ADMIN_ACCOUNTS='[{"email":"admin@example.com","password":"Admin!@34","role":"superadmin"}]'
```

### Login works on localhost but not on remote server (HTTP)

Session cookies have the `Secure` flag in production, so they are not sent over plain HTTP. If you access the app via `http://<ip>:<port>`, the browser silently drops the cookie.

```bash
# .env.local (on the remote server)
SPFN_AUTH_COOKIE_SECURE=false
```

See [Cookie Secure Flag](#cookie-secure-flag) for details.

### OAuth redirects to wrong URL

Both the provider callback URL and the post-login redirect are built from the **app** URL:
`NEXT_PUBLIC_SPFN_APP_URL` if set, otherwise `SPFN_APP_URL` (default `http://localhost:3000`).
Set them on the API server:

```bash
# .env.server
SPFN_APP_URL=http://localhost:3000
NEXT_PUBLIC_SPFN_APP_URL=http://localhost:3000
```

The landing path is `SPFN_AUTH_OAUTH_SUCCESS_URL` (default `/auth/callback`); errors go to
`SPFN_AUTH_OAUTH_ERROR_URL` (default `/auth/error?error={error}`), with a
[`reason` code](#error-page-reasons) and its fixed sentence.
