export {
    BUILT_IN_PERMISSIONS,
    createEleuthiaAuth,
    PERMISSION_MANAGE_ROLES,
    type EleuthiaAuthOptions,
    type EleuthiaAuthProvider,
} from "./plugin.ts"
export type {
    AuthenticationResponseJSON,
    PublicKeyCredentialCreationOptionsJSON,
    PublicKeyCredentialRequestOptionsJSON,
    RegistrationResponseJSON,
} from "@simplewebauthn/server"
export {
    InMemoryAuthStorageAdapter,
    toSessionUser,
    type AuthEmailSender,
    type AuthStorageAdapter,
    type StoredApiKeyRecord,
    type StoredPasskeyRecord,
    type StoredRoleRecord,
    type StoredSessionRecord,
    type StoredUserRecord,
    type StoredUserRoleRecord,
} from "./adapter.ts"
export {
    buildOtpAuthUri,
    computeTotpCodeForStep,
    generateBackupCodes,
    generateTotpSecret,
    generateUserPqeKeys,
    hashBackupCode,
    hashPassword,
    rewrapUserPqePrivateKey,
    validatePasswordStrength,
    verifyPassword,
    verifyTotpCodeWithStep,
} from "./crypto.ts"
export {
    clearAuthCookies,
    resolveAccessCookieDomain,
    setAuthCookies,
    type CookieBag,
    type CookieOptionsConfig,
} from "./cookies.ts"
export { createSmtpEmailSender, sendSmtpMail, type SmtpConfig } from "./smtp.ts"
export {
    authGuardPlugin,
    buildRbacModelSchemas,
    decryptAtRest,
    encryptAtRest,
    EphemeralStore,
    generateHexId,
    generatePrefixedToken,
    safeEqual,
    sha256Hex,
    SigningKeyManager,
    type ClientType,
    type JwkEntry,
    type MfaMethod,
    type PermissionDefinition,
    type RevokedEventPayload,
    type RoleDefinition,
    type SigningAlgorithm,
    type SigningKeyRecord,
    type SigningKeyStatus,
} from "../auth-core/index.ts"
export {
    ApiKeysModel,
    AuthModel,
    authModels,
    ErrorResponse,
    InternalAuthModel,
    MfaModel,
    OkResponse,
    PasskeysModel,
    PasswordSchema,
    RolesModel,
    SessionsModel,
    WellKnownAuthModel,
} from "./models.ts"
export type { AuthService, ClientMeta, IssuedTokensResult, MfaTicketState, SessionDto } from "./services/auth.service.ts"
export type { MfaService } from "./services/mfa.service.ts"
export type { PasskeyDto, PasskeysService } from "./services/passkeys.service.ts"
export type { QuickConnectService } from "./services/quick-connect.service.ts"
export type { ApiKeyDto, ApiKeysService } from "./services/api-keys.service.ts"
export type { EffectiveAccessDto, RoleDto, RolesService } from "./services/roles.service.ts"
