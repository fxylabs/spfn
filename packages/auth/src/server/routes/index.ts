/**
 * @spfn/auth - Main Router
 *
 * Combines all auth-related routes into a single router
 */

import { defineRouter } from '@spfn/core/route';
import {
    sendVerificationCode,
    verifyCode,
    register,
    requestSignupLink,
    confirmSignupLink,
    completeSignup,
    login,
    startDeviceAuth,
    startDeviceAuthWeb,
    pollDeviceAuth,
    getDeviceAuthInfo,
    approveDeviceAuth,
    denyDeviceAuth,
    issueDeviceLink,
    redeemDeviceLink,
    redeemDeviceLinkWeb,
    getDeviceLinkStatus,
    confirmDeviceLink,
    denyDeviceLink,
    cancelDeviceLink,
    pollDeviceLink,
    getDeviceLinkTerminal,
    logout,
    rotateKey,
    listKeys,
    revokeKey,
    revokeAllKeys,
    changePassword,
    getAuthSession,
    getAuthChannels,
    issueOneTimeToken,
} from './auth';
import {
    requestPasswordReset,
    confirmPasswordReset,
    completePasswordReset,
} from './auth/password-reset';
import { confirmRevokeAllLink, consumeRevokeAllLink } from './auth/revoke-all-link';
import {
    mfaTotpEnroll,
    mfaTotpConfirm,
    mfaDisable,
    mfaMarkPasskey,
    mfaRegenerateRecoveryCodes,
    mfaStatus,
    mfaStepUp,
    mfaStepUpOptions,
    mfaVerify,
    mfaVerifyOptions,
} from './auth/mfa';
import {
    setSessionBinding,
    getSessionBinding,
    sessionBindingDisableOptions,
    passkeyProofOptions,
} from './auth/session-binding';
import { sessionRenewOptions, sessionRenewVerify } from './auth/session-renew';
import {
    passkeyRegisterOptions,
    passkeyRegisterVerify,
    passkeyLoginOptions,
    passkeyLoginVerify,
    listPasskeys,
    renamePasskey,
    revokePasskey,
} from './auth/passkeys';
import {
    getInvitation,
    acceptInvitation,
    createInvitation,
    listInvitations,
    cancelInvitation,
    resendInvitation,
    deleteInvitation,
} from './invitations';
import { getUserProfile, updateUserProfile, checkUsername, updateUsername, updateLocale } from './users';
import { listSettings, getSetting, setSetting, resetSetting } from './users/settings';
import {
    oauthGoogleStart,
    oauthGoogleCallback,
    oauthStart,
    oauthProviders,
    getGoogleOAuthUrl,
    oauthFinalize,
    oauthProviderStart,
    oauthProviderCallback,
    oauthProviderCallbackPost,
    getProviderOAuthUrl,
    oauthNative,
    oauthAppleNativeStart,
    oauthUnlinkNotify,
    oauthUnlinkNotifyGet,
    oauthLinkStart,
    oauthUnlink,
} from './oauth';
import { androidAssetLinks } from './well-known';
import {
    listRoles,
    createAdminRole,
    updateAdminRole,
    deleteAdminRole,
    updateUserRole,
} from './admin';
import { requestAccountDeletion, cancelAccountDeletion } from './deletion';
import { issueOpsToken, listOpsTokens, revokeOpsToken } from './ops-tokens';
import {
    registerOAuth2Client,
    listOAuth2Grants,
    revokeOAuth2Grant,
    oauth2AuthorizationServerMetadata,
} from './oauth2';
import { getOAuth2Authorize, createOAuth2AuthorizationCode } from './oauth2/authorize';
import { oauth2Token, oauth2Revoke } from './oauth2/token';
import {
    gateChannels,
    gateSecondFactorMethods,
    markEnrolmentRoutes,
    ROUTE_CHANNELS,
    ROUTE_ENROLMENT,
    ROUTE_SECOND_FACTOR_METHODS,
} from './channels';

/**
 * Every auth route, ungated. Mounted only through `gateChannels`, with
 * `ROUTE_CHANNELS` (./channels.ts) — every key here must have an entry there.
 */
const authRoutes = {
    // Auth routes
    sendVerificationCode,
    verifyCode,
    register,
    // Verified-email signup routes
    requestSignupLink,
    confirmSignupLink,
    completeSignup,
    // Password reset routes
    requestPasswordReset,
    confirmPasswordReset,
    completePasswordReset,
    login,
    // Device-code login routes
    startDeviceAuth,
    startDeviceAuthWeb,
    pollDeviceAuth,
    getDeviceAuthInfo,
    approveDeviceAuth,
    denyDeviceAuth,
    // Device link routes
    issueDeviceLink,
    redeemDeviceLink,
    redeemDeviceLinkWeb,
    getDeviceLinkStatus,
    confirmDeviceLink,
    denyDeviceLink,
    cancelDeviceLink,
    pollDeviceLink,
    getDeviceLinkTerminal,
    // Passkey routes (WebAuthn)
    passkeyRegisterOptions,
    passkeyRegisterVerify,
    passkeyLoginOptions,
    passkeyLoginVerify,
    listPasskeys,
    renamePasskey,
    revokePasskey,
    // Second factor routes (MFA)
    mfaTotpEnroll,
    mfaTotpConfirm,
    mfaDisable,
    mfaMarkPasskey,
    mfaRegenerateRecoveryCodes,
    mfaStatus,
    mfaStepUp,
    mfaStepUpOptions,
    mfaVerify,
    mfaVerifyOptions,
    logout,
    rotateKey,
    listKeys,
    revokeKey,
    revokeAllKeys,
    // Signed sign-out-everywhere link routes
    confirmRevokeAllLink,
    consumeRevokeAllLink,
    changePassword,
    getAuthSession,
    // Which sign-in channels are on, for a sign-in page (#373) — public
    getAuthChannels,
    // Session binding routes (#97)
    setSessionBinding,
    getSessionBinding,
    sessionBindingDisableOptions,
    passkeyProofOptions,
    // Session renewal routes (#97) — public, like the sign-in paths
    sessionRenewOptions,
    sessionRenewVerify,
    // One-Time Token routes
    issueOneTimeToken,
    // Account deletion routes
    requestAccountDeletion,
    cancelAccountDeletion,
    // OAuth routes
    oauthGoogleStart,
    oauthGoogleCallback,
    oauthStart,
    oauthProviders,
    getGoogleOAuthUrl,
    oauthFinalize,
    oauthProviderStart,
    oauthProviderCallback,
    oauthProviderCallbackPost,
    getProviderOAuthUrl,
    oauthNative,
    // Sign in with Apple on Android: the native start (the callback relay is oauthProviderCallbackPost)
    oauthAppleNativeStart,
    oauthUnlinkNotify,
    oauthUnlinkNotifyGet,
    // Session-initiated link and unlink of a provider identity (#154)
    oauthLinkStart,
    oauthUnlink,
    // Android Digital Asset Links; 404 unless SPFN_AUTH_ANDROID_* is set
    androidAssetLinks,
    // Invitation routes
    getInvitation,
    acceptInvitation,
    createInvitation,
    listInvitations,
    cancelInvitation,
    resendInvitation,
    deleteInvitation,
    // User routes
    getUserProfile,
    updateUserProfile,
    checkUsername,
    updateUsername,
    updateLocale,
    // Per-person settings routes (#161), self-only
    listSettings,
    getSetting,
    setSetting,
    resetSetting,
    // Admin routes (superadmin only)
    listRoles,
    createAdminRole,
    updateAdminRole,
    deleteAdminRole,
    updateUserRole,
    // Ops token routes (admin only)
    issueOpsToken,
    listOpsTokens,
    revokeOpsToken,
    // OAuth 2.1 authorization server routes (MCP clients).
    // Answer 404 unless the app passed `authorizationServer` to createAuthLifecycle().
    registerOAuth2Client,
    getOAuth2Authorize,
    createOAuth2AuthorizationCode,
    oauth2Token,
    oauth2Revoke,
    listOAuth2Grants,
    revokeOAuth2Grant,
    oauth2AuthorizationServerMetadata,
};

/**
 * Main auth router
 * Exports all authentication-related routes
 *
 * Routes:
 * - Auth: /_auth/codes, /_auth/login, /_auth/logout, etc.
 * - OAuth: /_auth/oauth/google, /_auth/oauth/google/callback, etc.
 * - Invitations: /_auth/invitations/*
 * - Users: /_auth/users/* (profile, username, locale, settings)
 * - Deletion: /_auth/deletion/request, /_auth/deletion/cancel
 * - Admin: /_auth/admin/* (superadmin only)
 * - OAuth 2.1 authorization server: /_auth/oauth2/*, /.well-known/oauth-authorization-server
 * - Android App Link verification: /.well-known/assetlinks.json
 *
 * A route of a sign-in channel that is off in
 * `createAuthLifecycle({ channels })` answers 404 — see ./channels.ts. So does
 * a second-factor route of a method `createAuthLifecycle({ secondFactor })`
 * does not list, and each enrolment route carries the marker the global
 * `authenticate` recognises it by (`ROUTE_ENROLMENT`, same file).
 */
export const mainAuthRouter = defineRouter(
    gateChannels(
        gateSecondFactorMethods(markEnrolmentRoutes(authRoutes, ROUTE_ENROLMENT), ROUTE_SECOND_FACTOR_METHODS),
        ROUTE_CHANNELS,
    ),
    { packageName: '@spfn/auth' },
);

// For backward compatibility
export default mainAuthRouter;
