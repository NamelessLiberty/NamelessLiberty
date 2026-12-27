import { t } from "elysia"
import { validatePasswordStrength } from "./crypto.ts"

// ---------------------------------------------------------------------------
// Shared Primitives (with strict length & value bounds)
// ---------------------------------------------------------------------------

/**
 * Password policy schema enforced directly at the TypeBox validation boundary.
 * Reuses `validatePasswordStrength` in the `error` callback for exact per-rule
 * messages without echoing the submitted password back in error payloads.
 */
export const PasswordSchema = t.String({
    minLength: 12,
    maxLength: 256,
    pattern: "^(?=.*\\d.*\\d)(?=.*[A-Z])(?=.*[a-z])(?=.*[^A-Za-z0-9]).+$",
    error(ctx) {
        const path = ctx.errors?.[0]?.instancePath ?? ""
        const key = path.startsWith("/") ? path.slice(1) : path
        const record =
            ctx.value && typeof ctx.value === "object"
                ? (ctx.value as Record<string, unknown>)
                : undefined
        const candidate = typeof ctx.value === "string" ? ctx.value : record?.[key]
        if (typeof candidate === "string") {
            return { error: validatePasswordStrength(candidate) ?? "Invalid password" }
        }
        return {
            error: "Password must be 12-256 characters and include at least 2 numbers, 1 uppercase letter, 1 lowercase letter, and 1 special character",
        }
    },
})

export const ErrorResponse = t.Object({
    error: t.String({ minLength: 1, maxLength: 500 }),
})

export const OkResponse = t.Object({
    ok: t.Boolean(),
})

export const ClientTypeSchema = t.Union([
    t.Literal("web"),
    t.Literal("extension"),
    t.Literal("mobile"),
    t.Literal("desktop"),
    t.Literal("tv"),
])

export const MfaMethodSchema = t.Union([
    t.Literal("passkey"),
    t.Literal("totp"),
    t.Literal("email"),
    t.Literal("backup"),
])

export const SessionUserSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    username: t.String({ minLength: 1, maxLength: 64 }),
    email: t.String({ minLength: 1, maxLength: 254 }),
    emailVerified: t.Boolean(),
    displayName: t.Nullable(t.String({ maxLength: 120 })),
    avatarUrl: t.Nullable(t.String({ maxLength: 2048 })),
    totpEnabled: t.Boolean(),
    emailMfaEnabled: t.Boolean(),
    securityVersion: t.Integer({ minimum: 0 }),
})

export const IssuedTokensResponse = t.Object({
    accessToken: t.String({ minLength: 1, maxLength: 8192 }),
    refreshToken: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    expiresAt: t.String({ minLength: 1, maxLength: 64 }),
    sessionId: t.String({ minLength: 1, maxLength: 128 }),
    clientType: ClientTypeSchema,
    user: SessionUserSchema,
})

export const ClientMetaHeaders = t.Object({
    "x-client-type": t.Optional(t.String({ minLength: 1, maxLength: 32 })),
    "x-device-name": t.Optional(t.String({ minLength: 1, maxLength: 120 })),
    "user-agent": t.Optional(t.String({ maxLength: 1024 })),
    "x-forwarded-for": t.Optional(t.String({ maxLength: 256 })),
})

export const AuthHeaders = t.Object({
    authorization: t.Optional(t.String({ minLength: 1, maxLength: 8192 })),
    "x-api-key": t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    apikey: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    "user-agent": t.Optional(t.String({ maxLength: 1024 })),
    "x-forwarded-for": t.Optional(t.String({ maxLength: 256 })),
})

export const JwkSchema = t.Object(
    {
        kty: t.String({ minLength: 1, maxLength: 32 }),
        kid: t.String({ minLength: 1, maxLength: 128 }),
        use: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
        alg: t.Optional(t.String({ minLength: 1, maxLength: 32 })),
        crv: t.Optional(t.String({ minLength: 1, maxLength: 32 })),
        x: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
        y: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
        n: t.Optional(t.String({ minLength: 1, maxLength: 4096 })),
        e: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
    },
    { additionalProperties: true },
)

export const JwksResponse = t.Object({
    keys: t.Array(JwkSchema, { maxItems: 64 }),
})

// ---------------------------------------------------------------------------
// Controller: /.well-known (JWKS)
// ---------------------------------------------------------------------------

export const WellKnownAuthModel = {
    JwksGetResponse: JwksResponse,
}

// ---------------------------------------------------------------------------
// Controller: /auth
// Naming convention: <LocalRoute><Method> (e.g. LoginPost, QuickConnectInspectGet)
// ---------------------------------------------------------------------------

export const AuthModel = {
    CheckAvailabilityPostBody: t.Object({
        username: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        email: t.Optional(t.String({ minLength: 1, maxLength: 254 })),
    }),
    CheckAvailabilityPostResponse: t.Object({
        usernameTaken: t.Boolean(),
        emailTaken: t.Boolean(),
    }),

    RegisterPostBody: t.Object({
        username: t.String({ minLength: 3, maxLength: 64 }),
        email: t.String({ minLength: 3, maxLength: 254 }),
        password: PasswordSchema,
        displayName: t.Optional(t.String({ maxLength: 120 })),
        clientType: t.Optional(ClientTypeSchema),
        deviceName: t.Optional(t.String({ maxLength: 120 })),
    }),

    LoginPostBody: t.Object({
        identifier: t.String({ minLength: 1, maxLength: 254 }),
        password: t.String({ minLength: 1, maxLength: 256 }),
        clientType: t.Optional(ClientTypeSchema),
        deviceName: t.Optional(t.String({ maxLength: 120 })),
    }),
    LoginPostMfaRequired: t.Object({
        status: t.Literal("mfa_required"),
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
        methods: t.Array(MfaMethodSchema, { minItems: 1, maxItems: 4 }),
        expiresInSeconds: t.Integer({ minimum: 1 }),
    }),

    MfaTotpPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
        code: t.String({ minLength: 6, maxLength: 10 }),
    }),
    MfaBackupPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
        code: t.String({ minLength: 6, maxLength: 32 }),
    }),
    MfaEmailSendPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
    }),
    MfaEmailSendPostResponse: t.Object({
        ok: t.Boolean(),
        expiresInSeconds: t.Integer({ minimum: 1 }),
    }),
    MfaEmailVerifyPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
        code: t.String({ minLength: 6, maxLength: 10 }),
    }),
    MfaPasskeyOptionsPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
    }),
    PasskeyOptionsPostResponse: t.Object({
        challengeId: t.String({ minLength: 1, maxLength: 128 }),
        options: t.Record(t.String(), t.Unknown()),
    }),
    MfaPasskeyVerifyPostBody: t.Object({
        mfaTicket: t.String({ minLength: 1, maxLength: 256 }),
        challengeId: t.String({ minLength: 1, maxLength: 128 }),
        response: t.Record(t.String(), t.Unknown()),
    }),

    PasskeyOptionsPostBody: t.Optional(
        t.Object({
            identifier: t.Optional(t.String({ minLength: 1, maxLength: 254 })),
        }),
    ),
    PasskeyVerifyPostBody: t.Object({
        challengeId: t.String({ minLength: 1, maxLength: 128 }),
        response: t.Record(t.String(), t.Unknown()),
        clientType: t.Optional(ClientTypeSchema),
        deviceName: t.Optional(t.String({ maxLength: 120 })),
    }),

    QuickConnectInitPostBody: t.Optional(
        t.Object({
            clientType: t.Optional(ClientTypeSchema),
            deviceName: t.Optional(t.String({ maxLength: 120 })),
        }),
    ),
    QuickConnectInitPostResponse: t.Object({
        code: t.String({ minLength: 4, maxLength: 16 }),
        secret: t.String({ minLength: 16, maxLength: 256 }),
        expiresAt: t.String({ minLength: 1, maxLength: 64 }),
        expiresInSeconds: t.Integer({ minimum: 1 }),
        qrUrl: t.Nullable(t.String({ maxLength: 2048 })),
    }),
    QuickConnectPollPostBody: t.Object({
        secret: t.String({ minLength: 1, maxLength: 256 }),
    }),
    QuickConnectPollPostResponse: t.Union([
        t.Object({ status: t.Literal("pending") }),
        t.Object({
            status: t.Literal("approved"),
            accessToken: t.String({ minLength: 1, maxLength: 8192 }),
            refreshToken: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
            expiresAt: t.String({ minLength: 1, maxLength: 64 }),
            sessionId: t.String({ minLength: 1, maxLength: 128 }),
            clientType: ClientTypeSchema,
            user: SessionUserSchema,
        }),
    ]),
    QuickConnectInspectGetQuery: t.Object({
        code: t.String({ minLength: 4, maxLength: 16 }),
    }),
    QuickConnectInspectGetResponse: t.Object({
        code: t.String({ minLength: 4, maxLength: 16 }),
        clientType: ClientTypeSchema,
        deviceName: t.String({ maxLength: 120 }),
        ipAddress: t.Nullable(t.String({ maxLength: 64 })),
        status: t.Union([t.Literal("pending"), t.Literal("approved")]),
        expiresAt: t.String({ minLength: 1, maxLength: 64 }),
    }),
    QuickConnectApprovePostBody: t.Object({
        code: t.String({ minLength: 4, maxLength: 16 }),
    }),

    RefreshPostBody: t.Optional(
        t.Object({
            refreshToken: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        }),
    ),
    LogoutPostBody: t.Optional(
        t.Object({
            refreshToken: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        }),
    ),

    MeGetResponse: t.Object({
        user: SessionUserSchema,
        authKind: t.Nullable(
            t.Union([
                t.Literal("session"),
                t.Literal("apiKey"),
                t.Literal("oauth"),
                t.Literal("service"),
            ]),
        ),
        sessionId: t.Nullable(t.String({ maxLength: 128 })),
        amr: t.Array(t.String({ maxLength: 64 }), { maxItems: 16 }),
        scopes: t.Array(t.String({ maxLength: 128 }), { maxItems: 128 }),
        roles: t.Array(t.String({ maxLength: 64 }), { maxItems: 128 }),
        permissions: t.Array(t.String({ maxLength: 128 }), { maxItems: 256 }),
    }),

    PasswordChangePostBody: t.Object({
        currentPassword: t.String({ minLength: 1, maxLength: 256 }),
        newPassword: PasswordSchema,
    }),
}

// ---------------------------------------------------------------------------
// Controller: /sessions
// ---------------------------------------------------------------------------

export const SessionItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    clientType: t.String({ minLength: 1, maxLength: 32 }),
    deviceName: t.Nullable(t.String({ maxLength: 120 })),
    userAgent: t.Nullable(t.String({ maxLength: 1024 })),
    ipAddress: t.Nullable(t.String({ maxLength: 64 })),
    authMethods: t.Array(t.String({ maxLength: 64 }), { maxItems: 16 }),
    lastActiveAt: t.String({ minLength: 1, maxLength: 64 }),
    expiresAt: t.String({ minLength: 1, maxLength: 64 }),
    createdAt: t.String({ minLength: 1, maxLength: 64 }),
})

export const SessionsModel = {
    GetResponse: t.Object({
        currentSessionId: t.Nullable(t.String({ maxLength: 128 })),
        sessions: t.Array(SessionItemSchema, { maxItems: 500 }),
    }),
    ByIdDeleteParams: t.Object({
        id: t.String({ minLength: 1, maxLength: 128 }),
    }),
    DeleteResponse: t.Object({
        ok: t.Boolean(),
        revoked: t.Integer({ minimum: 0 }),
    }),
}

// ---------------------------------------------------------------------------
// Controller: /mfa
// ---------------------------------------------------------------------------

export const MfaModel = {
    StatusGetResponse: t.Object({
        totpEnabled: t.Boolean(),
        emailMfaEnabled: t.Boolean(),
        passkeyCount: t.Integer({ minimum: 0 }),
        backupCodesRemaining: t.Integer({ minimum: 0 }),
        methods: t.Array(MfaMethodSchema, { maxItems: 4 }),
    }),
    TotpSetupPostResponse: t.Object({
        secret: t.String({ minLength: 16, maxLength: 128 }),
        otpauthUri: t.String({ minLength: 1, maxLength: 1024 }),
        expiresInSeconds: t.Integer({ minimum: 1 }),
    }),
    TotpEnablePostBody: t.Object({
        code: t.String({ minLength: 6, maxLength: 10 }),
    }),
    TotpDisablePostBody: t.Object({
        password: t.String({ minLength: 1, maxLength: 256 }),
    }),
    EmailSendSetupPostResponse: t.Object({
        ok: t.Boolean(),
        expiresInSeconds: t.Integer({ minimum: 1 }),
    }),
    EmailEnablePostBody: t.Object({
        code: t.String({ minLength: 6, maxLength: 10 }),
    }),
    EmailDisablePostBody: t.Object({
        password: t.String({ minLength: 1, maxLength: 256 }),
    }),
    BackupCodesRegeneratePostBody: t.Object({
        password: t.String({ minLength: 1, maxLength: 256 }),
    }),
    BackupCodesRegeneratePostResponse: t.Object({
        codes: t.Array(t.String({ minLength: 6, maxLength: 32 }), { minItems: 1, maxItems: 32 }),
    }),
}

// ---------------------------------------------------------------------------
// Controller: /passkeys
// ---------------------------------------------------------------------------

export const PasskeyItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    credentialId: t.String({ minLength: 1, maxLength: 1024 }),
    name: t.String({ minLength: 1, maxLength: 100 }),
    deviceType: t.Nullable(t.String({ maxLength: 64 })),
    backedUp: t.Boolean(),
    transports: t.Array(t.String({ maxLength: 64 }), { maxItems: 16 }),
    lastUsedAt: t.Nullable(t.String({ maxLength: 64 })),
    createdAt: t.String({ minLength: 1, maxLength: 64 }),
})

export const PasskeysModel = {
    GetResponse: t.Object({
        passkeys: t.Array(PasskeyItemSchema, { maxItems: 100 }),
    }),
    RegisterOptionsPostResponse: t.Object({
        challengeId: t.String({ minLength: 1, maxLength: 128 }),
        options: t.Record(t.String(), t.Unknown()),
    }),
    RegisterVerifyPostBody: t.Object({
        challengeId: t.String({ minLength: 1, maxLength: 128 }),
        name: t.String({ minLength: 1, maxLength: 100 }),
        response: t.Record(t.String(), t.Unknown()),
    }),
    RegisterVerifyPostResponse: t.Object({
        passkey: PasskeyItemSchema,
    }),
    ByIdParams: t.Object({
        id: t.String({ minLength: 1, maxLength: 128 }),
    }),
    ByIdPatchBody: t.Object({
        name: t.String({ minLength: 1, maxLength: 100 }),
    }),
    ByIdPatchResponse: t.Object({
        passkey: PasskeyItemSchema,
    }),
    ByIdDeleteBody: t.Object({
        password: t.String({ minLength: 1, maxLength: 256 }),
    }),
}

// ---------------------------------------------------------------------------
// Controller: /api-keys
// ---------------------------------------------------------------------------

export const ApiKeyItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    name: t.String({ minLength: 1, maxLength: 100 }),
    publicId: t.String({ minLength: 1, maxLength: 64 }),
    prefixPreview: t.String({ minLength: 1, maxLength: 128 }),
    scopes: t.Array(t.String({ maxLength: 128 }), { maxItems: 128 }),
    allowedApps: t.Array(t.String({ maxLength: 64 }), { maxItems: 64 }),
    disabled: t.Boolean(),
    expiresAt: t.Nullable(t.String({ maxLength: 64 })),
    lastUsedAt: t.Nullable(t.String({ maxLength: 64 })),
    createdAt: t.String({ minLength: 1, maxLength: 64 }),
})

export const ApiKeysModel = {
    GetResponse: t.Object({
        apiKeys: t.Array(ApiKeyItemSchema, { maxItems: 200 }),
    }),
    PostBody: t.Object({
        name: t.String({ minLength: 1, maxLength: 100 }),
        scopes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 })),
        allowedApps: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 })),
        expiresAt: t.Optional(t.Nullable(t.String({ minLength: 1, maxLength: 64 }))),
    }),
    PostResponse: t.Object({
        apiKey: ApiKeyItemSchema,
        secretKey: t.String({ minLength: 16, maxLength: 512 }),
    }),
    ByIdParams: t.Object({
        id: t.String({ minLength: 1, maxLength: 128 }),
    }),
    ByIdPatchBody: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
        scopes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 128 })),
        allowedApps: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 })),
        disabled: t.Optional(t.Boolean()),
        expiresAt: t.Optional(t.Nullable(t.String({ minLength: 1, maxLength: 64 }))),
    }),
    ByIdPatchResponse: t.Object({
        apiKey: ApiKeyItemSchema,
    }),
}

// ---------------------------------------------------------------------------
// Controller: /roles
// ---------------------------------------------------------------------------

export const RoleItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    appId: t.Nullable(t.String({ maxLength: 64 })),
    name: t.String({ minLength: 1, maxLength: 64 }),
    description: t.Nullable(t.String({ maxLength: 500 })),
    permissions: t.Array(t.String({ maxLength: 128 }), { maxItems: 256 }),
    createdAt: t.String({ minLength: 1, maxLength: 64 }),
    updatedAt: t.String({ minLength: 1, maxLength: 64 }),
})

export const EffectiveAccessSchema = t.Object({
    appId: t.Nullable(t.String({ maxLength: 64 })),
    roles: t.Array(t.String({ maxLength: 64 }), { maxItems: 128 }),
    permissions: t.Array(t.String({ maxLength: 128 }), { maxItems: 256 }),
    roleDetails: t.Array(RoleItemSchema, { maxItems: 128 }),
})

export const PermissionItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    description: t.String({ maxLength: 500 }),
    builtIn: t.Boolean(),
})

export const RolesModel = {
    PermissionsGetResponse: t.Object({
        permissions: t.Array(PermissionItemSchema, { maxItems: 500 }),
    }),
    MeGetQuery: t.Object({
        appId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
    }),
    MeGetResponse: EffectiveAccessSchema,
    GetQuery: t.Object({
        appId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        includeGlobal: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
    }),
    GetResponse: t.Object({
        roles: t.Array(RoleItemSchema, { maxItems: 500 }),
    }),
    PostBody: t.Object({
        appId: t.Optional(t.Nullable(t.String({ minLength: 1, maxLength: 64 }))),
        name: t.String({ minLength: 1, maxLength: 64 }),
        description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
        permissions: t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 256 }),
    }),
    PostResponse: t.Object({
        role: RoleItemSchema,
    }),
    ByIdParams: t.Object({
        id: t.String({ minLength: 1, maxLength: 128 }),
    }),
    ByIdPatchBody: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
        permissions: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 256 })),
    }),
    ByIdPatchResponse: t.Object({
        role: RoleItemSchema,
    }),
    AppsByAppIdParams: t.Object({
        appId: t.String({ minLength: 1, maxLength: 64 }),
    }),
    AppsByAppIdPutBody: t.Object({
        roles: t.Array(
            t.Object({
                name: t.String({ minLength: 1, maxLength: 64 }),
                description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
                permissions: t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 256 }),
            }),
            { maxItems: 100 },
        ),
    }),
    AppsByAppIdPutResponse: t.Object({
        appId: t.String({ minLength: 1, maxLength: 64 }),
        roles: t.Array(RoleItemSchema, { maxItems: 100 }),
    }),
    UsersByUserIdParams: t.Object({
        userId: t.String({ minLength: 1, maxLength: 128 }),
    }),
    UsersByUserIdPostBody: t.Object({
        roleId: t.String({ minLength: 1, maxLength: 128 }),
    }),
    UsersByUserIdPostResponse: t.Object({
        ok: t.Boolean(),
        created: t.Boolean(),
        role: RoleItemSchema,
        access: EffectiveAccessSchema,
    }),
    UsersByUserIdByRoleIdParams: t.Object({
        userId: t.String({ minLength: 1, maxLength: 128 }),
        roleId: t.String({ minLength: 1, maxLength: 128 }),
    }),
}

// ---------------------------------------------------------------------------
// Controller: /internal/auth
// ---------------------------------------------------------------------------

export const InternalAuthModel = {
    VerifyKeyPostBody: t.Object({
        apiKey: t.String({ minLength: 1, maxLength: 512 }),
        appId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
    }),
    VerifyKeyPostResponse: t.Object({
        valid: t.Boolean(),
        apiKeyId: t.Nullable(t.String({ maxLength: 128 })),
        user: t.Nullable(SessionUserSchema),
        scopes: t.Array(t.String({ maxLength: 128 }), { maxItems: 128 }),
        allowedApps: t.Array(t.String({ maxLength: 64 }), { maxItems: 64 }),
        roles: t.Array(t.String({ maxLength: 64 }), { maxItems: 128 }),
        permissions: t.Array(t.String({ maxLength: 128 }), { maxItems: 256 }),
        expiresAt: t.Nullable(t.String({ maxLength: 64 })),
    }),
    UserAccessByUserIdParams: t.Object({
        userId: t.String({ minLength: 1, maxLength: 128 }),
    }),
    UserAccessByUserIdQuery: t.Object({
        appId: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
    }),
    UserAccessByUserIdGetResponse: EffectiveAccessSchema,
}

// ---------------------------------------------------------------------------
// Registered Reference Model Map (visible in OpenAPI components.schemas)
// ---------------------------------------------------------------------------

export const authModels = {
    // Common
    "Common.Error": ErrorResponse,
    "Common.Ok": OkResponse,
    "Common.SessionUser": SessionUserSchema,
    "Common.IssuedTokens": IssuedTokensResponse,
    "Common.ClientMetaHeaders": ClientMetaHeaders,
    "Common.AuthHeaders": AuthHeaders,
    "Common.Jwks": JwksResponse,

    // Auth
    "Auth.CheckAvailabilityPost.Body": AuthModel.CheckAvailabilityPostBody,
    "Auth.CheckAvailabilityPost.Response": AuthModel.CheckAvailabilityPostResponse,
    "Auth.RegisterPost.Body": AuthModel.RegisterPostBody,
    "Auth.LoginPost.Body": AuthModel.LoginPostBody,
    "Auth.LoginPost.MfaRequired": AuthModel.LoginPostMfaRequired,
    "Auth.MfaTotpPost.Body": AuthModel.MfaTotpPostBody,
    "Auth.MfaBackupPost.Body": AuthModel.MfaBackupPostBody,
    "Auth.MfaEmailSendPost.Body": AuthModel.MfaEmailSendPostBody,
    "Auth.MfaEmailSendPost.Response": AuthModel.MfaEmailSendPostResponse,
    "Auth.MfaEmailVerifyPost.Body": AuthModel.MfaEmailVerifyPostBody,
    "Auth.MfaPasskeyOptionsPost.Body": AuthModel.MfaPasskeyOptionsPostBody,
    "Auth.PasskeyOptionsPost.Response": AuthModel.PasskeyOptionsPostResponse,
    "Auth.MfaPasskeyVerifyPost.Body": AuthModel.MfaPasskeyVerifyPostBody,
    "Auth.PasskeyOptionsPost.Body": AuthModel.PasskeyOptionsPostBody,
    "Auth.PasskeyVerifyPost.Body": AuthModel.PasskeyVerifyPostBody,
    "Auth.QuickConnectInitPost.Body": AuthModel.QuickConnectInitPostBody,
    "Auth.QuickConnectInitPost.Response": AuthModel.QuickConnectInitPostResponse,
    "Auth.QuickConnectPollPost.Body": AuthModel.QuickConnectPollPostBody,
    "Auth.QuickConnectPollPost.Response": AuthModel.QuickConnectPollPostResponse,
    "Auth.QuickConnectInspectGet.Query": AuthModel.QuickConnectInspectGetQuery,
    "Auth.QuickConnectInspectGet.Response": AuthModel.QuickConnectInspectGetResponse,
    "Auth.QuickConnectApprovePost.Body": AuthModel.QuickConnectApprovePostBody,
    "Auth.RefreshPost.Body": AuthModel.RefreshPostBody,
    "Auth.LogoutPost.Body": AuthModel.LogoutPostBody,
    "Auth.MeGet.Response": AuthModel.MeGetResponse,
    "Auth.PasswordChangePost.Body": AuthModel.PasswordChangePostBody,

    // Sessions
    "Sessions.Item": SessionItemSchema,
    "Sessions.Get.Response": SessionsModel.GetResponse,
    "Sessions.ByIdDelete.Params": SessionsModel.ByIdDeleteParams,
    "Sessions.Delete.Response": SessionsModel.DeleteResponse,

    // MFA
    "Mfa.StatusGet.Response": MfaModel.StatusGetResponse,
    "Mfa.TotpSetupPost.Response": MfaModel.TotpSetupPostResponse,
    "Mfa.TotpEnablePost.Body": MfaModel.TotpEnablePostBody,
    "Mfa.TotpDisablePost.Body": MfaModel.TotpDisablePostBody,
    "Mfa.EmailSendSetupPost.Response": MfaModel.EmailSendSetupPostResponse,
    "Mfa.EmailEnablePost.Body": MfaModel.EmailEnablePostBody,
    "Mfa.EmailDisablePost.Body": MfaModel.EmailDisablePostBody,
    "Mfa.BackupCodesRegeneratePost.Body": MfaModel.BackupCodesRegeneratePostBody,
    "Mfa.BackupCodesRegeneratePost.Response": MfaModel.BackupCodesRegeneratePostResponse,

    // Passkeys
    "Passkeys.Item": PasskeyItemSchema,
    "Passkeys.Get.Response": PasskeysModel.GetResponse,
    "Passkeys.RegisterOptionsPost.Response": PasskeysModel.RegisterOptionsPostResponse,
    "Passkeys.RegisterVerifyPost.Body": PasskeysModel.RegisterVerifyPostBody,
    "Passkeys.RegisterVerifyPost.Response": PasskeysModel.RegisterVerifyPostResponse,
    "Passkeys.ById.Params": PasskeysModel.ByIdParams,
    "Passkeys.ByIdPatch.Body": PasskeysModel.ByIdPatchBody,
    "Passkeys.ByIdPatch.Response": PasskeysModel.ByIdPatchResponse,
    "Passkeys.ByIdDelete.Body": PasskeysModel.ByIdDeleteBody,

    // API Keys
    "ApiKeys.Item": ApiKeyItemSchema,
    "ApiKeys.Get.Response": ApiKeysModel.GetResponse,
    "ApiKeys.Post.Body": ApiKeysModel.PostBody,
    "ApiKeys.Post.Response": ApiKeysModel.PostResponse,
    "ApiKeys.ById.Params": ApiKeysModel.ByIdParams,
    "ApiKeys.ByIdPatch.Body": ApiKeysModel.ByIdPatchBody,
    "ApiKeys.ByIdPatch.Response": ApiKeysModel.ByIdPatchResponse,

    // Roles
    "Roles.Item": RoleItemSchema,
    "Roles.PermissionItem": PermissionItemSchema,
    "Roles.PermissionsGet.Response": RolesModel.PermissionsGetResponse,
    "Roles.EffectiveAccess": EffectiveAccessSchema,
    "Roles.MeGet.Query": RolesModel.MeGetQuery,
    "Roles.MeGet.Response": RolesModel.MeGetResponse,
    "Roles.Get.Query": RolesModel.GetQuery,
    "Roles.Get.Response": RolesModel.GetResponse,
    "Roles.Post.Body": RolesModel.PostBody,
    "Roles.Post.Response": RolesModel.PostResponse,
    "Roles.ById.Params": RolesModel.ByIdParams,
    "Roles.ByIdPatch.Body": RolesModel.ByIdPatchBody,
    "Roles.ByIdPatch.Response": RolesModel.ByIdPatchResponse,
    "Roles.AppsByAppId.Params": RolesModel.AppsByAppIdParams,
    "Roles.AppsByAppIdPut.Body": RolesModel.AppsByAppIdPutBody,
    "Roles.AppsByAppIdPut.Response": RolesModel.AppsByAppIdPutResponse,
    "Roles.UsersByUserId.Params": RolesModel.UsersByUserIdParams,
    "Roles.UsersByUserIdPost.Body": RolesModel.UsersByUserIdPostBody,
    "Roles.UsersByUserIdPost.Response": RolesModel.UsersByUserIdPostResponse,
    "Roles.UsersByUserIdByRoleId.Params": RolesModel.UsersByUserIdByRoleIdParams,

    // Internal Auth
    "InternalAuth.VerifyKeyPost.Body": InternalAuthModel.VerifyKeyPostBody,
    "InternalAuth.VerifyKeyPost.Response": InternalAuthModel.VerifyKeyPostResponse,
    "InternalAuth.UserAccessByUserId.Params": InternalAuthModel.UserAccessByUserIdParams,
    "InternalAuth.UserAccessByUserId.Query": InternalAuthModel.UserAccessByUserIdQuery,
    "InternalAuth.UserAccessByUserIdGet.Response": InternalAuthModel.UserAccessByUserIdGetResponse,
} as const
