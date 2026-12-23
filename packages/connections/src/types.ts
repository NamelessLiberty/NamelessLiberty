export type ConnectionAuthType = "oauth2" | "apiKey" | "credentials"

export type ConnectionVisibility = "private" | "friends" | "public"

export type ConnectionCategory = "anime" | "manga" | "media" | "music" | "social"

export type ConnectionSettingField =
  | {
      key: string
      label: string
      description?: string
      type: "boolean"
      defaultValue: boolean
    }
  | {
      key: string
      label: string
      description?: string
      type: "string"
      defaultValue: string
      placeholder?: string
    }
  | {
      key: string
      label: string
      description?: string
      type: "number"
      defaultValue: number
      min?: number
      max?: number
    }
  | {
      key: string
      label: string
      description?: string
      type: "select"
      defaultValue: string
      options: Array<{ label: string; value: string }>
    }

export interface ConnectionCredentialField {
  key: string
  label: string
  placeholder?: string
  secret?: boolean
  required?: boolean
}

export interface ConnectionOAuthConfig {
  authorizationPath: string
  tokenPath: string
  scopes: string[]
  usePkce?: boolean
  tokenUrlBase?: string
  authorizeUrlBase?: string
  tokenContentType?: "form" | "json"
  buildAuthUrl?: (params: {
    clientId: string
    callbackUrl: string
    state: string
    codeChallenge?: string
    apiUrl: string
  }) => string
  exchangeCode?: (params: {
    code: string
    clientId: string
    clientSecret: string
    callbackUrl: string
    codeVerifier?: string
    apiUrl: string
  }) => Promise<{
    accessToken: string
    refreshToken?: string
    expiresIn?: number
    extraCredentials?: Partial<ConnectionCredentials>
  }>
}

export interface ConnectionCredentials {
  accessToken?: string
  refreshToken?: string
  expiresAt?: string
  apiKey?: string
  username?: string
  password?: string
  sessionKey?: string
}

export interface ConnectionProfileData {
  externalId: string
  externalUsername: string
  externalDisplayName?: string | null
  externalAvatarUrl?: string | null
  externalUrl?: string | null
  metadata?: Record<string, unknown>
}

export interface ConnectionAdapter {
  id: string
  name: string
  category: ConnectionCategory
  description: string
  authType: ConnectionAuthType
  defaultApiUrl: string
  supportsCustomApiUrl: boolean
  oauthConfig?: ConnectionOAuthConfig
  credentialFields?: ConnectionCredentialField[]
  settingsSchema: ConnectionSettingField[]
  prepareCredentials?: (credentials: ConnectionCredentials, apiUrl: string) => Promise<ConnectionCredentials>
  fetchProfile: (
    credentials: ConnectionCredentials,
    apiUrl: string,
    options?: { clientId?: string }
  ) => Promise<ConnectionProfileData>
  refreshToken?: (params: {
    refreshToken: string
    clientId: string
    clientSecret: string
    apiUrl: string
  }) => Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }>
}
