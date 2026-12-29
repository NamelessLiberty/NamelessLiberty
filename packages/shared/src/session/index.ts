export {
    eleuthiaSession,
    type EleuthiaSessionOptions,
    type LocalAuthProvider,
} from "./plugin.ts"
export { SessionRevocationCache } from "./revocation.ts"
export { syncAppRoles, type SyncAppRolesOptions } from "./sync-roles.ts"
export type {
    AuthKind,
    AuthSession,
    SessionUser,
    TokenPrefixConfig,
    VerifiedApiKeyResult,
} from "../auth-core/index.ts"
export {
    authGuardPlugin,
    buildRbacModelSchemas,
    createTokenConfig,
    getGlobalAuthOverrides,
    hasPermission,
    hasRole,
    hasScope,
    getRequestAuthSession,
    markRequestPublic,
    setGlobalAuthOverrides,
    type AuthOverrides,
    type PermissionDefinition,
    type RoleDefinition,
} from "../auth-core/index.ts"
