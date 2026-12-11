/**
 * @spfn/auth - Users Entity
 *
 * Main user table supporting multiple authentication methods
 *
 * Features:
 * - Email or phone-based registration
 * - Password authentication (bcrypt)
 * - OAuth support (nullable passwordHash)
 * - Role-based access control (RBAC)
 * - Account status management
 * - Email/phone verification
 */

import { ACCOUNT_DELETION_STATES, SESSION_BINDINGS, USER_STATUSES } from '../types';
import { sql } from 'drizzle-orm';
import { text, boolean, index, integer, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps, enumText, utcTimestamp, foreignKey, softDelete } from '@spfn/core/db';
import { bytea } from './custom-types';
import { roles } from './roles';
import { authSchema } from './schema';

export const users = authSchema.table('users',
    {
        // Identity
        id: id(),

        // Public-facing UUID (for URLs, external APIs)
        // Never expose internal bigserial ID externally
        publicId: uuid('public_id').notNull().unique().defaultRandom(),

        // Email address (unique identifier, or opaque val_e_* token when identityPii is configured)
        // Used for: login, password reset, notifications
        email: text('email').unique(),

        // Keyed HMAC lookup digest for exact email matching when identityPii is configured
        emailLookupDigest: bytea('email_lookup_digest'),

        // Custody / identity PII subject identifier owning this account's email token(s)
        emailSubjectId: text('email_subject_id'),

        // Phone number in E.164 international format
        // Format: +[country code][number] (e.g., +821012345678)
        // Used for: SMS login, 2FA, notifications
        phone: text('phone').unique(),

        // Username (unique, optional)
        // Used for: display, mention, public profile URL
        username: text('username').unique(),

        // Authentication
        // Bcrypt password hash ($2b$10$[salt][hash], 60 chars)
        // Nullable to support OAuth-only accounts
        passwordHash: text('password_hash'),

        // Whether the account should choose a new password: set for accounts
        // seeded from the admin-account env, returned by sign-in, cleared when
        // the password changes or is reset. The package does not enforce it;
        // an app that wants a forced change gates on it itself.
        passwordChangeRequired: boolean('password_change_required').notNull().default(false),

        // Authorization (Role-Based Access Control)
        // Foreign key to roles table
        // References built-in roles: user (default), admin, superadmin
        // Can also reference custom roles created at runtime
        // Restrict: an account is not part of its role. Deleting a role some
        // account holds is refused (`deleteRole`, 409 RoleInUseError); the
        // operator reassigns the accounts first.
        roleId: foreignKey('role', () => roles.id, { onDelete: 'restrict' }),

        // Account status: whether an operator lets the account in
        // - active: Normal operation (default)
        // - inactive: Deactivated (user request, dormant)
        // - suspended: Locked (security incident, ToS violation)
        // Written by setAccountStatus alone
        status: enumText('status', USER_STATUSES).default('active').notNull(),

        // Where the account is in its deletion — a fact of its own, so asking for
        // or cancelling a deletion never touches the status above
        // - null: no deletion asked for (default)
        // - pending: requested, within the grace period (recoverable); the purge
        //   date is on the request row (account_deletion_requests)
        // - deleted: purged in anonymize mode (hard-delete removes the row)
        // Written by setAccountDeletion alone
        deletion: enumText('deletion', ACCOUNT_DELETION_STATES),

        // Verification timestamps
        // null = unverified, timestamp = verified at this time
        // Email verification (via verification code or magic link)
        emailVerifiedAt: utcTimestamp('email_verified_at'),

        // Phone verification (via SMS OTP)
        phoneVerifiedAt: utcTimestamp('phone_verified_at'),

        // Generation counter for this account's device keys
        // Incremented in the same statement that revokes every active key, so no
        // caller can revoke globally and forget to move it
        // Used for: binding a signed sign-out-everywhere link to the generation
        // it was issued against — a link is dead once any other path has already
        // signed every device out — and admitting a device key, which records the
        // generation it was created under (`user_public_keys.key_epoch`) and is
        // refused once this has moved past it
        keyEpoch: integer('key_epoch').notNull().default(0),

        // Whether this account's web sessions run on a key bound to a passkey
        // 'none' (default): the key lives 90 days and a copy of the session
        //   cookie signs with it for as long as it lasts — the behaviour every
        //   account had before this column existed
        // 'passkey': a web session started through the trusted Next.js proxy gets
        //   a key that expires in hours, and only a fresh WebAuthn assertion can
        //   put a new one in the cookie
        // Opt-in, and only while the account has a live platform passkey to renew
        // with. Leaving 'passkey' needs a fresh credential, never key age alone
        sessionBinding: enumText('session_binding', SESSION_BINDINGS).notNull().default('none'),

        // When the setting above last changed, so an account timeline can say
        // when the protection was turned on or off
        // null: never changed — the account has been on the default since it existed
        sessionBindingChangedAt: utcTimestamp('session_binding_changed_at'),

        // Metadata
        // Last successful login timestamp
        // Used for: security auditing, dormant account detection
        lastLoginAt: utcTimestamp('last_login_at'),

        ...timestamps(),

        // Soft delete (deletedAt / deletedBy) — set when the account deletion purge job
        // anonymizes the row (deletion -> 'deleted'). Hard-delete mode removes the row
        // instead, so these stay null for that strategy.
        ...softDelete(),
    },
    (table) => [
        // Indexes for query optimization
        index('users_public_id_idx').on(table.publicId),
        index('users_email_idx').on(table.email),
        uniqueIndex('users_email_lookup_digest_unique').on(table.emailLookupDigest),
        // The folded form, for lookups that must find an address whatever case
        // it was stored in. Not unique: an install can still hold rows that
        // differ only by case (the boot backfill leaves those to the operator),
        // and a unique index would fail to build there
        index('users_email_folded_idx').on(sql`lower(btrim(${table.email}))`),
        index('users_phone_idx').on(table.phone),
        index('users_username_idx').on(table.username),
        index('users_status_idx').on(table.status),
        index('users_role_id_idx').on(table.roleId),
    ],
);

// Type exports
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
