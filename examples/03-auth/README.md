# 03 · Auth

Adds **authentication, sessions, and RBAC** to the [02 · Database CRUD](../02-database-crud)
slice using [`@spfn/auth`](../../packages/auth/README.md). Diff this against `02` to see
exactly what auth wires in — four small edits and one protected route.

## What it shows

- **Global authentication** with public opt-outs: reads (`listExamples`, `getExample`) are
  public via `.skip(['auth'])`; writes and `getMe` require a signed-in user.
- **A protected route** (`src/server/routes/me.ts`) reading the user via `getAuth(c)`.
- **Session-aware UI** (`src/app/page.tsx`) using `getSession()` in a Server Component.
- **Admin seeding from env** (`SPFN_AUTH_ADMIN_EMAIL`/`_PASSWORD` in `.env.server`) — the
  account is created on boot with the `superadmin` role, and must change its password before its
  session may do anything else.
- **A login page** (`src/app/login/page.tsx`): email/password form for seeded accounts
  (`authApi.login` — the interceptor saves the session cookie) plus the OAuth buttons. It takes
  `?returnUrl=` and carries it on: a sign-in that needs a second step goes to the confirm page, one
  that must change its password to the security page, each with the return path.
- **Pages that protect themselves**: each protected page begins with
  `protectPage('<its own path>')` (`src/lib/protect-page.ts`), which reads the session with
  `getAuthSessionData()` and sends a visitor it cannot serve to sign in, to renew a bound session,
  or to the security page — with `?returnUrl=` the page's path, so the visitor comes back. What
  the page needs beyond that (a role, a permission) it checks itself, and refuses by rendering.
  No layout guards: a layout is given no request path, so it cannot say where to come back to.
- **The second step** (`src/app/auth/mfa`): the confirm page an account with a second factor
  reaches when it signs in on a new device — from the password sign-in and from both OAuth flows,
  at `/auth/mfa`, the default `SPFN_AUTH_MFA_CONFIRM_PATH`.
- **A security page** (`src/app/account/security`): the password change a seeded administrator
  must make first, then an authenticator app (TOTP — the secret as text and as an `otpauth:` link,
  no QR library) with its recovery codes shown once, then on to the return path.
- **The terminal link page** (`src/app/admin/terminal`): where `spfn ops token issue` sends an
  administrator to let the CLI in — the press that issues the link, every state of the link and its
  controls, each refusal, the step-up prompt (`src/app/components/step-up-prompt.tsx`) when the
  second factor was proved too long ago, and the response headers `next.config.ts` sets for it.
- The full `authApi` surface (register / login / session / logout / …) mounted at `/_auth/*`.
- **Real Apple, Google, Kakao, and Naver OAuth buttons**, provider-status detection, callback finalization, and logout.

This example is the finished code for the site tutorial
([superfunction.xyz/docs/tutorial](https://superfunction.xyz/docs/tutorial), source
`site/pages/docs/tutorial.md`).

## The four wiring points

| File | Wiring |
| --- | --- |
| `src/server/server.config.ts` | `.lifecycle(createAuthLifecycle())` — validates env, seeds admins, inits RBAC |
| `src/server/router.ts` | `.packages([authRouter])` + `.use([authenticate])` — mounts auth routes, applies global auth |
| `src/app/api/rpc/[routeName]/route.ts` | `import '@spfn/auth/nextjs/api'` (interceptor); the generated `routeMap` already holds the /_auth/* routes |
| migrations | `pnpm spfn db migrate` — creates the auth tables (users, keys, roles, …) |

Auth uses **asymmetric, client-signed JWTs**: the client holds the private key (in an
encrypted session cookie), signs each request, and the server verifies with the stored
public key. The server never holds a private key.

## Getting started

> Prerequisites: Node 22.23.4+, pnpm, Docker (Postgres).
> The example uses `3890` for Next.js and `8890` for the SPFN API. It maps
> Postgres to `55432` and Redis to `56379` to avoid common port conflicts.

From the repo root, `pnpm install`. Then in this directory:

```bash
# 1. Start Postgres
docker compose up -d

# 2. Configure environment — secrets are split across two files by audience
cp .env.local.example .env.local      # SPFN_AUTH_SESSION_SECRET lives here (Next.js)
cp .env.server.example .env.server    # provider/token secrets live here (server only)

# Replace every <...> placeholder. Generate independent random values; do not reuse them.
openssl rand -base64 48               # session or verification secret
openssl rand -base64 32               # OAuth token encryption key material

# 3. Generate the client route map + run migrations
pnpm codegen
pnpm spfn db migrate

# 4. Run these in separate terminals. This example uses 3890 because 3790-3799
#    may be reserved by other SPFN workspaces on a development machine.
pnpm spfn:server
pnpm spfn:next
```

Open `http://localhost:3890`: the examples list (public) renders immediately and the session
banner shows which social providers are configured.

### Walk-through: from the seeded administrator to a terminal with an ops token

1. **`/admin/terminal` signed out** → the page sends you to `/login?returnUrl=%2Fadmin%2Fterminal`.
   `/dashboard` and `/admin` do the same with their own paths.
2. **Sign in** with the seeded admin (`SPFN_AUTH_ADMIN_EMAIL` / `_PASSWORD` from `.env.server`).
   The account must change its password, so the sign-in goes to
   `/account/security?returnUrl=%2Fadmin%2Fterminal`; until the change, every other page sends you
   there too.
3. **Change the password.** The page then offers an authenticator app.
4. **Enrol.** Add the key to an authenticator app (type it, or open the `otpauth:` link on a device
   that has one), type the code it shows, and write down the ten recovery codes: they are shown this
   once. **I have written them down** goes on to `/admin/terminal`. The example does not require a
   second factor (`secondFactor` is not set), so **Not now** skips it — but then nothing asks for one
   below, and the step-up paths have nothing to ask.
5. **`/admin`** → its own check finds the `superadmin` role and links to the terminal page. A
   social-login `user` is told the area is not for it.
6. **Let a terminal in.** In a terminal, from this directory:

   ```bash
   pnpm spfn ops token issue --name demo --scopes example:read --app http://localhost:8890
   ```

   The CLI reads the page's URL from the backend (`SPFN_AUTH_TERMINAL_LINK_PATH`, set in
   `.env.server`), prints `http://localhost:3890/admin/terminal` and asks for a code — it asks for no
   password. On the page press **Let a terminal in**: it shows a code. Type the code into the
   terminal; the terminal shows a two-digit number, and the page shows the terminal that used the
   code and a box. Type the terminal's number on the page and press **Let it in**. The terminal is
   let in for at most the step-up window (10 minutes), issues the token, prints it once and signs
   itself out; the page says the terminal has its key.
7. **Use the token** against the example's ops route:

   ```bash
   export SPFN_OPS_TOKEN=<the token>
   pnpm spfn ops list --app http://localhost:8890
   pnpm spfn ops call countExamples --app http://localhost:8890
   ```
8. **Sign out and in again.** The account now has a second factor and the browser holds a new key,
   so the sign-in goes to `/auth/mfa`, asks for a code (or a recovery code), and comes back to the
   return path.

**Trying the step-up paths by hand.** The terminal page asks for the second factor again (the step-up
prompt) when this browser proved it more than `SPFN_AUTH_MFA_STEP_UP_MINUTES` ago — at **Let a
terminal in**, and again at **Let it in**. Ten minutes is long to wait, so set a short window in
`.env.server` and restart `pnpm spfn:server`:

```bash
SPFN_AUTH_MFA_STEP_UP_MINUTES=0.5   # fractional minutes are read: 30 seconds
```

It shortens more than the prompt: the window caps how long a terminal's key may live, so the page
offers the terminal at most those 30 seconds, and the terminal's own window — the browser's step-up
carried over — closes with it, so a token issued after it answers `STEP_UP_REQUIRED`. It shortens
every other sensitive change of an enrolled account the same way (a password change, signing out
every device, changing the second factor). Remove it when you are done.

**Redis shared with another app.** Server-sent events fan out over the cache's pub/sub channels,
whose default prefix (`spfn:sse:`) every SPFN app shares: an app on one Redis with another sets its
own `SPFN_SSE_CHANNEL_PREFIX` in `.env.server` (the server warns at boot while it is on the default);
an app with its own `CACHE_URL` needs nothing. The example runs without Redis too — leave
`CACHE_URL` empty.

Programmatic login is one call — the interceptor generates keys and saves the session cookie:

```typescript
import { authApi } from '@spfn/auth';

await authApi.login.call({ body: { email: 'admin@example.com', password: '…' } });
// now api.getMe.call({}) and POST /examples succeed
```

(Email/password *registration* additionally requires the `/_auth/verify-code` flow — a
verification token from a mail/SMS provider — which this example skips; normal users
register via OAuth.)

See [`packages/auth/README.md`](../../packages/auth/README.md) for the full register/login
key-exchange flow, OAuth, and RBAC.

### Environment variables

Auth secrets are split by audience (see `packages/auth/README.md`):

- `.env.local` — the Next.js process: `SPFN_AUTH_SESSION_SECRET` (≥32 chars, validated),
  `SPFN_API_URL`, `NEXT_PUBLIC_SPFN_APP_URL`
- `.env.server` — the SPFN server only: `NODE_ENV`, `SPFN_LOG_LEVEL`, `DATABASE_URL`,
  `CACHE_URL`, verification/token-encryption secrets (the token keyring also encrypts the TOTP
  secret), the admin seed account, `SPFN_AUTH_TERMINAL_LINK_PATH` (the terminal link page — it ships
  with the page, because setting it tells every terminal the page exists), provider credentials
  (Google, Kakao, Naver, GitHub, Apple)

## End-to-end social login (Google · Kakao · Naver)

The example calls `authApi.oauthProviders` to enable only configured buttons, then starts login
through `authApi.getProviderOAuthUrl`. The Next.js interceptor generates the client key pair and
OAuth state. Provider callbacks return to the web origin and are forwarded to SPFN by the rewrite
in `next.config.ts`; `/auth/callback` then finalizes the encrypted session cookie.

### Google Cloud console

1. Create an OAuth client (type: Web application) under APIs & Services → Credentials.
2. Register `http://localhost:3890/_auth/oauth/google/callback` as an authorized redirect URI
   (this is the default callback — `{app origin}/_auth/oauth/google/callback`).
3. Set `SPFN_AUTH_GOOGLE_CLIENT_ID` and `SPFN_AUTH_GOOGLE_CLIENT_SECRET`.

### Kakao developer console

1. Enable Kakao Login and register the web platform for `http://localhost:3890`.
2. Register `http://localhost:3890/_auth/oauth/kakao/callback` as a redirect URI.
3. Enable the email consent item (`account_email`) used by the example.
4. Put the REST API key in `SPFN_AUTH_KAKAO_CLIENT_ID`. If the client-secret feature is enabled,
   also set `SPFN_AUTH_KAKAO_CLIENT_SECRET`.

### Naver developer console

1. Create a Naver Login application and select the profile fields you want to test.
2. Register `http://localhost:3890/_auth/oauth/naver/callback` as the callback URL.
3. Set `SPFN_AUTH_NAVER_CLIENT_ID` and `SPFN_AUTH_NAVER_CLIENT_SECRET`.

### Apple developer console

1. Create a Services ID with Sign in with Apple enabled; register the app domain and
   `https://<app>/_auth/oauth/apple/callback` as the Return URL.
2. Create a Sign in with Apple key, download its `.p8` file, and note the Key ID and your Team ID.
3. Set `SPFN_AUTH_APPLE_SERVICES_ID`, `SPFN_AUTH_APPLE_TEAM_ID`, `SPFN_AUTH_APPLE_KEY_ID`, and
   `SPFN_AUTH_APPLE_PRIVATE_KEY_FILE` (the `.p8` path).
4. Apple accepts https Return URLs only (no localhost), so test through an https domain.

Restart `pnpm spfn:server` after changing `.env.server`; keep `pnpm spfn:next` running in the
other terminal. A configured button becomes enabled on the home page. After provider consent, a
successful test returns to `/auth/callback`, stores the SPFN session and redirects to the return
path: from the home page to `/`, which displays the internal user ID with a sign-out button; from
`/login`, to the page that sent you there. An account with a second factor stops at `/auth/mfa`
on the way.

Naver does not provide a verified-email claim. The example therefore creates/links the account by
Naver's provider user ID and does not automatically attach its email to an existing SPFN account.

## Public vs protected

```typescript
// Public read — opt out of the global authenticate middleware
route.get('/examples').input({ ... }).skip(['auth']).handler(...)

// Protected — global authenticate gates it; read the user from context
route.get('/me').handler(async (c) => { const { user } = getAuth(c); /* ... */ });
```

## Next step

This is the top of the current ladder. For OAuth, RBAC roles/permissions, invitations, and
events, read [`packages/auth/README.md`](../../packages/auth/README.md).
