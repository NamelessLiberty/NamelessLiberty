import type { ConnectionAdapter } from "../types"
import { fetchJson, refreshOAuth2Token } from "./oauth-helper"

export const mangabakaAdapter: ConnectionAdapter = {
  id: "mangabaka",
  name: "MangaBaka",
  category: "manga",
  description: "Sync manga reading lists with MangaBaka.",
  authType: "oauth2",
  defaultApiUrl: "https://api.mangabaka.org",
  supportsCustomApiUrl: true,
  oauthConfig: {
    authorizeUrlBase: "https://mangabaka.org",
    authorizationPath: "/auth/oauth2/authorize",
    tokenUrlBase: "https://mangabaka.org",
    tokenPath: "/auth/oauth2/token",
    scopes: ["library.read", "library.write", "openid", "profile", "offline_access"],
  },
  settingsSchema: [
    { key: "autoUpdateList", label: "Auto-update reading progress", type: "boolean", defaultValue: true },
  ],
  async fetchProfile(credentials, apiUrl) {
    const base = apiUrl.replace(/\/$/, "")
    const user = await fetchJson<{ id: string | number; username: string; avatar?: string }>(
      `${base}/v1/me`,
      { headers: { authorization: `Bearer ${credentials.accessToken ?? ""}` } }
    )
    return {
      externalId: String(user.id),
      externalUsername: user.username,
      externalDisplayName: user.username,
      externalAvatarUrl: user.avatar ?? null,
      externalUrl: `https://mangabaka.org/user/${user.username}`,
    }
  },
  refreshToken: ({ refreshToken, clientId, clientSecret }) =>
    refreshOAuth2Token({
      tokenUrl: "https://mangabaka.org/auth/oauth2/token",
      refreshToken,
      clientId,
      clientSecret,
    }),
}
