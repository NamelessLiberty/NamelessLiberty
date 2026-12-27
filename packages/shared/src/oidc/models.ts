import { t } from "elysia"

// ---------------------------------------------------------------------------
// Shared OIDC / OAuth 2.1 Primitives
// ---------------------------------------------------------------------------

export const OidcErrorResponse = t.Object({
    error: t.String({ minLength: 1, maxLength: 128 }),
    error_description: t.Optional(t.String({ minLength: 1, maxLength: 500 })),
})

export const OidcOkResponse = t.Object({
    ok: t.Boolean(),
})

export const OidcAuthHeaders = t.Object({
    authorization: t.Optional(t.String({ minLength: 1, maxLength: 8192 })),
    "x-api-key": t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    apikey: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
})

export const OidcJwkSchema = t.Object(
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

export const OidcJwksResponse = t.Object({
    keys: t.Array(OidcJwkSchema, { maxItems: 64 }),
})

// ---------------------------------------------------------------------------
// Controller: /.well-known
// ---------------------------------------------------------------------------

export const OidcWellKnownModel = {
    DiscoveryMetadataGetResponse: t.Object({
        issuer: t.String({ minLength: 1, maxLength: 2048 }),
        authorization_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        token_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        userinfo_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        revocation_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        introspection_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        device_authorization_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        end_session_endpoint: t.String({ minLength: 1, maxLength: 2048 }),
        jwks_uri: t.String({ minLength: 1, maxLength: 2048 }),
        response_types_supported: t.Array(t.String({ maxLength: 64 }), { maxItems: 16 }),
        subject_types_supported: t.Array(t.String({ maxLength: 32 }), { maxItems: 8 }),
        id_token_signing_alg_values_supported: t.Array(t.String({ maxLength: 32 }), { maxItems: 16 }),
        scopes_supported: t.Array(t.String({ maxLength: 128 }), { maxItems: 64 }),
        token_endpoint_auth_methods_supported: t.Array(t.String({ maxLength: 64 }), { maxItems: 16 }),
        grant_types_supported: t.Array(t.String({ maxLength: 128 }), { maxItems: 16 }),
        code_challenge_methods_supported: t.Array(t.String({ maxLength: 16 }), { maxItems: 8 }),
        claims_supported: t.Array(t.String({ maxLength: 64 }), { maxItems: 64 }),
    }),
    JwksGetResponse: OidcJwksResponse,
}

// ---------------------------------------------------------------------------
// Controller: /oauth
// ---------------------------------------------------------------------------

export const OidcModel = {
    AuthorizeGetQuery: t.Object({
        response_type: t.String({ minLength: 1, maxLength: 64 }),
        client_id: t.String({ minLength: 1, maxLength: 128 }),
        redirect_uri: t.String({ minLength: 1, maxLength: 2048 }),
        scope: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
        state: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
        nonce: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
        code_challenge: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        code_challenge_method: t.Optional(t.String({ minLength: 1, maxLength: 16 })),
        prompt: t.Optional(t.String({ minLength: 1, maxLength: 32 })),
    }),

    AuthorizeDetailsGetQuery: t.Object({
        request_id: t.String({ minLength: 1, maxLength: 256 }),
    }),
    AuthorizeDetailsGetResponse: t.Object({
        requestId: t.String({ minLength: 1, maxLength: 256 }),
        clientId: t.String({ minLength: 1, maxLength: 128 }),
        clientName: t.String({ minLength: 1, maxLength: 100 }),
        scopes: t.Array(t.String({ maxLength: 128 }), { maxItems: 64 }),
        redirectUri: t.String({ minLength: 1, maxLength: 2048 }),
    }),

    AuthorizeDecisionPostBody: t.Object({
        requestId: t.String({ minLength: 1, maxLength: 256 }),
        approve: t.Boolean(),
    }),
    AuthorizeDecisionPostResponse: t.Object({
        redirectTo: t.String({ minLength: 1, maxLength: 4096 }),
    }),

    TokenPostBody: t.Object({
        grant_type: t.String({ minLength: 1, maxLength: 128 }),
        code: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        redirect_uri: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
        code_verifier: t.Optional(t.String({ minLength: 1, maxLength: 256 })),
        refresh_token: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        device_code: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        client_id: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        client_secret: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        scope: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
    }),
    TokenPostResponse: t.Object({
        token_type: t.String({ minLength: 1, maxLength: 32 }),
        access_token: t.String({ minLength: 1, maxLength: 8192 }),
        expires_in: t.Integer({ minimum: 1 }),
        scope: t.String({ maxLength: 1024 }),
        refresh_token: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
        id_token: t.Optional(t.String({ minLength: 1, maxLength: 8192 })),
    }),

    DevicePostBody: t.Object({
        client_id: t.String({ minLength: 1, maxLength: 128 }),
        scope: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
    }),
    DevicePostResponse: t.Object({
        device_code: t.String({ minLength: 1, maxLength: 512 }),
        user_code: t.String({ minLength: 4, maxLength: 16 }),
        verification_uri: t.String({ minLength: 1, maxLength: 2048 }),
        verification_uri_complete: t.String({ minLength: 1, maxLength: 2048 }),
        expires_in: t.Integer({ minimum: 1 }),
        interval: t.Integer({ minimum: 1 }),
    }),

    DeviceApprovePostBody: t.Object({
        userCode: t.String({ minLength: 4, maxLength: 16 }),
        approve: t.Boolean(),
    }),
    DeviceApprovePostResponse: t.Object({
        ok: t.Boolean(),
        status: t.Union([t.Literal("approved"), t.Literal("denied")]),
    }),

    UserinfoResponse: t.Record(t.String(), t.Unknown()),

    RevokePostBody: t.Object({
        token: t.String({ minLength: 1, maxLength: 8192 }),
        client_id: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        client_secret: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    }),

    IntrospectPostBody: t.Object({
        token: t.String({ minLength: 1, maxLength: 8192 }),
        client_id: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        client_secret: t.Optional(t.String({ minLength: 1, maxLength: 512 })),
    }),
    IntrospectPostResponse: t.Object(
        {
            active: t.Boolean(),
            token_type: t.Optional(t.String({ maxLength: 32 })),
            sub: t.Optional(t.String({ maxLength: 128 })),
            client_id: t.Optional(t.String({ maxLength: 128 })),
            scope: t.Optional(t.String({ maxLength: 1024 })),
            exp: t.Optional(t.Number()),
        },
        { additionalProperties: true },
    ),

    EndSessionGetQuery: t.Object({
        post_logout_redirect_uri: t.Optional(t.String({ minLength: 1, maxLength: 2048 })),
        client_id: t.Optional(t.String({ minLength: 1, maxLength: 128 })),
        state: t.Optional(t.String({ minLength: 1, maxLength: 1024 })),
    }),
}

// ---------------------------------------------------------------------------
// Controller: /oauth/clients
// ---------------------------------------------------------------------------

export const OAuthClientItemSchema = t.Object({
    id: t.String({ minLength: 1, maxLength: 128 }),
    clientId: t.String({ minLength: 1, maxLength: 128 }),
    name: t.String({ minLength: 1, maxLength: 100 }),
    description: t.Nullable(t.String({ maxLength: 500 })),
    logoUri: t.Nullable(t.String({ maxLength: 2048 })),
    redirectUris: t.Array(t.String({ minLength: 1, maxLength: 2048 }), { maxItems: 50 }),
    postLogoutRedirectUris: t.Array(t.String({ minLength: 1, maxLength: 2048 }), { maxItems: 50 }),
    grantTypes: t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 16 }),
    allowedScopes: t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
    isPublic: t.Boolean(),
    isFirstParty: t.Boolean(),
    createdAt: t.String({ minLength: 1, maxLength: 64 }),
    updatedAt: t.String({ minLength: 1, maxLength: 64 }),
})

export const OidcClientsModel = {
    GetResponse: t.Object({
        clients: t.Array(OAuthClientItemSchema, { maxItems: 200 }),
    }),
    PostBody: t.Object({
        name: t.String({ minLength: 1, maxLength: 100 }),
        description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
        logoUri: t.Optional(t.Nullable(t.String({ maxLength: 2048 }))),
        redirectUris: t.Array(t.String({ minLength: 1, maxLength: 2048 }), { minItems: 1, maxItems: 50 }),
        postLogoutRedirectUris: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 2048 }), { maxItems: 50 })),
        grantTypes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 16 })),
        allowedScopes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 })),
        isPublic: t.Optional(t.Boolean()),
        isFirstParty: t.Optional(t.Boolean()),
    }),
    PostResponse: t.Object({
        client: OAuthClientItemSchema,
        clientSecret: t.Nullable(t.String({ minLength: 1, maxLength: 512 })),
    }),
    ByClientIdParams: t.Object({
        clientId: t.String({ minLength: 1, maxLength: 128 }),
    }),
    ByClientIdPatchBody: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
        description: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
        logoUri: t.Optional(t.Nullable(t.String({ maxLength: 2048 }))),
        redirectUris: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 2048 }), { maxItems: 50 })),
        postLogoutRedirectUris: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 2048 }), { maxItems: 50 })),
        grantTypes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 16 })),
        allowedScopes: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 })),
        isFirstParty: t.Optional(t.Boolean()),
    }),
    ByClientIdPatchResponse: t.Object({
        client: OAuthClientItemSchema,
    }),
}

// ---------------------------------------------------------------------------
// Registered Reference Model Map (visible in OpenAPI components.schemas)
// ---------------------------------------------------------------------------

export const oidcModels = {
    "Oidc.Error": OidcErrorResponse,
    "Oidc.Ok": OidcOkResponse,
    "Oidc.AuthHeaders": OidcAuthHeaders,
    "Oidc.Jwks": OidcJwksResponse,
    "Oidc.DiscoveryMetadata": OidcWellKnownModel.DiscoveryMetadataGetResponse,

    "Oidc.AuthorizeGet.Query": OidcModel.AuthorizeGetQuery,
    "Oidc.AuthorizeDetailsGet.Query": OidcModel.AuthorizeDetailsGetQuery,
    "Oidc.AuthorizeDetailsGet.Response": OidcModel.AuthorizeDetailsGetResponse,
    "Oidc.AuthorizeDecisionPost.Body": OidcModel.AuthorizeDecisionPostBody,
    "Oidc.AuthorizeDecisionPost.Response": OidcModel.AuthorizeDecisionPostResponse,
    "Oidc.TokenPost.Body": OidcModel.TokenPostBody,
    "Oidc.TokenPost.Response": OidcModel.TokenPostResponse,
    "Oidc.DevicePost.Body": OidcModel.DevicePostBody,
    "Oidc.DevicePost.Response": OidcModel.DevicePostResponse,
    "Oidc.DeviceApprovePost.Body": OidcModel.DeviceApprovePostBody,
    "Oidc.DeviceApprovePost.Response": OidcModel.DeviceApprovePostResponse,
    "Oidc.Userinfo.Response": OidcModel.UserinfoResponse,
    "Oidc.RevokePost.Body": OidcModel.RevokePostBody,
    "Oidc.IntrospectPost.Body": OidcModel.IntrospectPostBody,
    "Oidc.IntrospectPost.Response": OidcModel.IntrospectPostResponse,
    "Oidc.EndSessionGet.Query": OidcModel.EndSessionGetQuery,

    "OidcClients.Item": OAuthClientItemSchema,
    "OidcClients.Get.Response": OidcClientsModel.GetResponse,
    "OidcClients.Post.Body": OidcClientsModel.PostBody,
    "OidcClients.Post.Response": OidcClientsModel.PostResponse,
    "OidcClients.ByClientId.Params": OidcClientsModel.ByClientIdParams,
    "OidcClients.ByClientIdPatch.Body": OidcClientsModel.ByClientIdPatchBody,
    "OidcClients.ByClientIdPatch.Response": OidcClientsModel.ByClientIdPatchResponse,
} as const
